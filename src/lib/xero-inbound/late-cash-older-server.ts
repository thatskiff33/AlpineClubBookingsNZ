/**
 * WHAT A SERVER ON THE RELEASE BEFORE LEFT ON A LATE BANK TRANSFER (ALP-1136,
 * `INV-PAY-186`). Pure, over rows the settle has read under its locks. While a
 * deploy or a rollback overlaps, that server knows nothing of money that never
 * arrived, so what it writes has to be read for what it is.
 *
 * ITS TASK IS TOO SMALL, NEVER ITS RECEIPT. It counts a task closed as never
 * arrived as money dealt with, and that task's receipt as the 0 it holds. So it
 * raises the next transfer short by the mistake, beside a receipt for the whole
 * of it: $120 credited, a mistaken $180, then a real $190 gives a $10 task and a
 * $190 receipt. Those $180 were dealt with by nobody.
 *
 * CLOSED AGAIN AS RAISED IN ERROR. It can put a task closed as never arrived back
 * on the queue and close it again as raised in error: an officer saying the member
 * has that money. It leaves `neverArrivedReceiptCents` set, so the row still reads
 * as never arrived, and the next transfer would be owed a second time. Only the
 * dismissal's own audit entry says which close was the last.
 */
import { isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import type { HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { handBackRaisedCents, olderThan } from "@/lib/manual-refund-task-hand-back-journal";
import { IB_LATER_CASH_REASON } from "@/lib/xero-inbound/ib-receipt-reasons";
import { isClosedAsNeverArrived, type LateCashTaskRow, raisedCentsOf } from "@/lib/xero-inbound/late-cash-closed-tasks";

type DatedReceipt = { id: string; reason: string | null; amountCents: number; createdAt: Date };

/** A later transfer's task that recorded neither its payments nor its receipt: a server on the release before raised it. */
const raisedByOlderServer = (task: LateCashTaskRow) => isLaterTransfersTask(task) && task.lateCashXeroPaymentIds.length === 0 && task.lateCashReceiptId === null;

/**
 * Whether a task closed as never arrived was closed so when `raised` was. One the
 * app closed again itself (`recloseReplacedLateCash`, no officer) was closed
 * before that, whatever its date says now.
 */
const closedBefore = (closed: LateCashTaskRow, raised: LateCashTaskRow) =>
  closed.completedByMemberId === null || (closed.completedAt !== null && closed.completedAt <= raised.createdAt);

/** The receipt such a task was raised with: written just before it, after the one before it was raised, and named by no task. */
function receiptRaisedWith<R extends DatedReceipt>(task: LateCashTaskRow, previous: LateCashTaskRow | undefined, unnamed: readonly R[]): R | undefined {
  return unnamed
    .filter((row) => row.createdAt <= task.createdAt && (previous === undefined || row.createdAt > previous.createdAt))
    .reduce<R | undefined>((latest, row) => (latest === undefined || row.createdAt >= latest.createdAt ? row : latest), undefined);
}

/**
 * The cents an older server counted as dealt with that nobody dealt with, all of
 * them on receipts. Never more than the tasks closed as never arrived when it
 * raised its own, each counted once: a task a reopen lowered is also smaller than
 * its receipt, and the rest of that one was returned by hand.
 */
export function countedByOlderServerCents(tasks: readonly LateCashTaskRow[], receipts: readonly DatedReceipt[]): number {
  const named = new Set(tasks.map((task) => task.lateCashReceiptId));
  const unnamed = receipts.filter((row) => row.reason === IB_LATER_CASH_REASON && !named.has(row.id));
  const neverArrived = tasks.filter(isClosedAsNeverArrived);
  const raised = tasks.filter(raisedByOlderServer).sort((a, b) => (olderThan(a, b) ? -1 : 1));
  return raised.reduce((counted, task, index) => {
    const receipt = receiptRaisedWith(task, raised[index - 1], unnamed);
    const shortCents = Math.max(0, (receipt?.amountCents ?? 0) - handBackRaisedCents(task));
    const uncountedCents = Math.max(0, raisedCentsOf(neverArrived.filter((closed) => closedBefore(closed, task))) - counted);
    return counted + Math.min(shortCents, uncountedCents);
  }, 0);
}

const RAISED_IN_ERROR: HandBackDismissReason = "raised-in-error";

/**
 * The tasks as their LAST dismissal left them, and which of them read differently for it. `newestReasons` is what the
 * newest dismissal entry of each task recorded (`newestDismissReasons`). A close as never arrived by this release, an
 * officer's or the app's own, records `never-arrived`; so one that reads as never arrived but was last dismissed as
 * raised in error was closed so by an older server. It is read as that: dealt with for ever, the officers told once
 * when its payments change (`restingOnClosedTasks`), and its receipt as holding its cents again (`receiptsAsPutBack`),
 * which a reopen here puts right in the records. A task with no entry, or any other reason, stands as its row reads.
 */
export function asLastDismissed(tasks: readonly LateCashTaskRow[], newestReasons: ReadonlyMap<string, string | null>): { tasks: LateCashTaskRow[]; raisedInErrorIds: ReadonlySet<string> } {
  const raisedInErrorIds = new Set(tasks.filter((task) => isClosedAsNeverArrived(task) && newestReasons.get(task.id) === RAISED_IN_ERROR).map((task) => task.id));
  return { tasks: tasks.map((task) => (raisedInErrorIds.has(task.id) ? { ...task, neverArrivedReceiptCents: null } : task)), raisedInErrorIds };
}

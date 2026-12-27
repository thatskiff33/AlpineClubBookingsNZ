/**
 * WHAT A SERVER ON THE RELEASE BEFORE LEFT ON A LATE BANK TRANSFER (ALP-1136,
 * `INV-PAY-188`). Pure, over rows the settle has read under its locks. While a
 * deploy or a rollback overlaps, that server knows nothing of money that never
 * arrived, so what it writes has to be read for what it is.
 *
 * ITS TASK IS TOO SMALL, NEVER ITS RECEIPT. It counts a task closed as never
 * arrived as money dealt with, and that task's receipt as the 0 it holds. So it
 * raises the next transfer short by the mistake, beside a receipt for the whole
 * of it: $120 credited, a mistaken $180, then a real $190 gives a $10 task and a
 * $190 receipt. Those $180 were dealt with by nobody.
 *
 * WHAT IT DID TO THE CLOSED TASK ITSELF. It can put a task closed as never arrived
 * back on the queue, and then leave it open, close it again as raised in error or
 * as money the club keeps, or mark it paid. It leaves `neverArrivedReceiptCents`
 * set and the receipt at 0. Only the audit entries say what it did and when
 * (`late-cash-never-arrived-history.ts`).
 */
import { ManualRefundTaskDismissalOutcome, ManualRefundTaskStatus } from "@prisma/client";
import { type NeverArrivedHistory, raisedByOlderServer, tasksThatMayHoldMoneyOf } from "@/lib/late-cash-never-arrived-history";
import type { HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { handBackRaisedCents, olderThan } from "@/lib/manual-refund-task-hand-back-journal";
import { IB_LATER_CASH_REASON } from "@/lib/xero-inbound/ib-receipt-reasons";
import { isClosedAsNeverArrived, type LateCashTaskRow, raisedCentsOf } from "@/lib/xero-inbound/late-cash-closed-tasks";

type DatedReceipt = { id: string; reason: string | null; amountCents: number; createdAt: Date };

/**
 * Whether an older server had counted the cents of a task that reads as never arrived when it raised `raised`: from the
 * day its receipt was first emptied, because that server counts the task the same open or closed.
 */
const countedWhenRaised = (closed: LateCashTaskRow, raised: LateCashTaskRow) => {
  const since = closed.neverArrivedSince ?? closed.completedAt;
  return since !== null && since <= raised.createdAt;
};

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
    const uncountedCents = Math.max(0, raisedCentsOf(neverArrived.filter((closed) => countedWhenRaised(closed, task))) - counted);
    return counted + Math.min(shortCents, uncountedCents);
  }, 0);
}

type ClosedTask = Pick<LateCashTaskRow, "status" | "dismissalOutcome" | "neverArrivedReceiptCents">;

const RAISED_IN_ERROR: HandBackDismissReason = "raised-in-error";

/** Closed as never arrived by this release, an officer's close or the app's own, and by nobody another way since. */
const standsAsNeverArrived = (task: ClosedTask, history: NeverArrivedHistory | undefined) => isClosedAsNeverArrived(task) && history?.lastReason !== RAISED_IN_ERROR;

/**
 * Whether an older server put a task closed as never arrived back and then dealt with it another way: marked it paid,
 * or closed it as raised in error or as money the club keeps. No door here leaves a task so, and on this release alone
 * it is always false: a put-back clears `neverArrivedReceiptCents` (`CLEARED_FOUR_WAY_STATE`), and Mark paid, Dismiss and
 * the imported booking's credit refuse an open task that still holds it (`assertNoUnfinishedReopen`).
 */
export const settledByOlderServer = (task: ClosedTask, history: NeverArrivedHistory | undefined): boolean =>
  task.neverArrivedReceiptCents !== null && task.status !== ManualRefundTaskStatus.OPEN && !standsAsNeverArrived(task, history);

/**
 * The payment's tasks as they stand once what an older server did to one closed as never arrived is read for what it is.
 * `histories` holds every task with `neverArrivedReceiptCents` set (`readNeverArrivedHistories`). One that still stands
 * closed so reads as its row does. One that server put back:
 *
 * - READS AS NEVER ARRIVED STILL while a task this release raised may hold its money: that one was sized with it counting
 *   for nothing, so counting both would hide the next transfer. A task itself closed as never arrived holds none.
 * - OTHERWISE STANDS AS THAT SERVER LEFT IT, open, paid, kept or raised in error, and its receipt reads as holding its
 *   cents again (`putBackCents`). Not where that server has raised a task since: the receipt it wrote is for all the cash
 *   no receipt held, these cents too.
 */
export function asOlderServerLeft(rows: readonly LateCashTaskRow[], histories: ReadonlyMap<string, NeverArrivedHistory>): { tasks: LateCashTaskRow[]; putBackCents: ReadonlyMap<string, number> } {
  const putBackCents = new Map<string, number>();
  const tasks = rows.map((row): LateCashTaskRow => {
    const history = histories.get(row.id);
    if (row.neverArrivedReceiptCents === null || !history) return row;
    const neverArrivedSince = history.closes[0].from;
    if (standsAsNeverArrived(row, history)) return { ...row, neverArrivedSince };
    const holders = tasksThatMayHoldMoneyOf(row, histories, rows);
    if (holders.some((other) => !raisedByOlderServer(other) && !standsAsNeverArrived(other, histories.get(other.id)))) {
      const completedAt = history.closes.at(-1)!.from;
      return { ...row, status: ManualRefundTaskStatus.DISMISSED, dismissalOutcome: ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR, completedAt, neverArrivedSince };
    }
    if (row.lateCashReceiptId !== null && !holders.some(raisedByOlderServer)) putBackCents.set(row.lateCashReceiptId, row.neverArrivedReceiptCents);
    return { ...row, neverArrivedReceiptCents: null };
  });
  return { tasks, putBackCents };
}

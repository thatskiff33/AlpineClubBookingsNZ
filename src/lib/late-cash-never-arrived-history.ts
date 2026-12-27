/**
 * WHEN A LATE BANK TRANSFER'S TASK STOOD CLOSED AS "THE MONEY NEVER ARRIVED", and which newer task may hold its money
 * (ALP-1136, `INV-PAY-188`, `INV-SSOT`). One rule for every reader: the settle (`late-cash-older-server.ts`), a put-back,
 * and Mark paid (both `late-cash-never-arrived.ts`).
 *
 * While a deploy or a rollback overlaps, a server on the release before can put such a task back, close it again another
 * way or mark it paid. It leaves `neverArrivedReceiptCents` set and the receipt at 0, and it clears or rewrites the
 * task's own dates. Each dismissal and reopen commits its audit entry with it, so those entries say what happened when.
 */
import type { Prisma } from "@prisma/client";
import { isLaterTransfersTask, LATE_CASH_AFTER_NEVER_ARRIVED_MARK, listsEveryPaymentOf } from "@/lib/late-cash-task-marks";
import { MANUAL_REFUND_TASK_DISMISS_ACTION, putsReceiptBack } from "@/lib/manual-refund-task-audit";
import type { HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { MANUAL_REFUND_TASK_REOPEN_ACTION } from "@/lib/manual-refund-task-reopen-audit";

/** One stretch the task stood closed so: `until` is the reopen that ended it, or null while it lasts. */
type NeverArrivedClose = { from: Date; until: Date | null };

/** `closes`, oldest first and never empty: every one since its receipt was last emptied. `lastReason`: its newest dismissal's. */
export type NeverArrivedHistory = { lastReason: string | null; closes: readonly [NeverArrivedClose, ...NeverArrivedClose[]] };

type DatedTask = { id: string; createdAt: Date; completedAt: Date | null };

const NEVER_ARRIVED: HandBackDismissReason = "never-arrived";

type Entry = { action: string; createdAt: Date; metadata: unknown };

/** Pure: one task's dismissal and reopen entries, oldest first. With no such close among them, the task's own dates stand in. */
export function neverArrivedHistoryOf(task: DatedTask, entries: readonly Entry[]): NeverArrivedHistory {
  let lastReason: string | null = null;
  let closes: NeverArrivedClose[] = [];
  for (const { action, createdAt, metadata } of entries) {
    if (action === MANUAL_REFUND_TASK_DISMISS_ACTION) {
      const reason = (metadata as { dismissReason?: unknown } | null)?.dismissReason;
      lastReason = typeof reason === "string" ? reason : null;
      if (lastReason === NEVER_ARRIVED) closes.push({ from: createdAt, until: null });
    } else {
      // This release's reopen gives the receipt its cents again, so nothing before it matters; an older server's does not.
      closes = putsReceiptBack(metadata) ? [] : closes.map((close) => ({ ...close, until: close.until ?? createdAt }));
    }
  }
  const [first = { from: task.completedAt ?? task.createdAt, until: null }, ...rest] = closes;
  return { lastReason, closes: [first, ...rest] };
}

/**
 * The history of each task, read under the caller's locks: every writer of an entry, on either release, holds `lock(1)`,
 * so the newest entry is the last act. A read of committed rows that takes no lock of its own.
 */
export async function readNeverArrivedHistories(tx: Prisma.TransactionClient, tasks: readonly DatedTask[]): Promise<Map<string, NeverArrivedHistory>> {
  if (tasks.length === 0) return new Map();
  const entries = await tx.auditLog.findMany({
    where: { entityType: "ManualRefundTask", entityId: { in: tasks.map((task) => task.id) }, action: { in: [MANUAL_REFUND_TASK_DISMISS_ACTION, MANUAL_REFUND_TASK_REOPEN_ACTION] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { entityId: true, action: true, createdAt: true, metadata: true },
  });
  return new Map(tasks.map((task) => [task.id, neverArrivedHistoryOf(task, entries.filter((entry) => entry.entityId === task.id))]));
}

export type RaisedLateCashTask = { id: string; occurrenceKey: string | null; createdAt: Date; lateCashXeroPaymentIds: readonly string[]; lateCashReceiptId: string | null };

const stoodAsNeverArrived = (history: NeverArrivedHistory | undefined, at: Date) =>
  history?.closes.some(({ from, until }) => at >= from && (until === null || at < until)) ?? false;

const namesAsNeverArrived = (raised: RaisedLateCashTask, closedId: string) => raised.occurrenceKey?.endsWith(`${LATE_CASH_AFTER_NEVER_ARRIVED_MARK}${closedId}`) ?? false;

/**
 * A later transfer's task that a server on the release before raised: it records neither its payments nor its receipt.
 * This release can record neither too, from a reading without ids whose cash the receipts already held; its key then
 * names the task closed as never arrived, which that release never writes.
 */
export const raisedByOlderServer = (task: RaisedLateCashTask): boolean =>
  isLaterTransfersTask(task) && task.lateCashXeroPaymentIds.length === 0 && task.lateCashReceiptId === null && !task.occurrenceKey?.includes(LATE_CASH_AFTER_NEVER_ARRIVED_MARK);

type ClosedTask = { id: string; lateCashXeroPaymentIds: readonly string[] };

/** Another later transfer's task, not raised while every payment `closed` recorded was still listed: its cents were then taken off. */
const isAnotherTransferThan = (closed: ClosedTask, raised: RaisedLateCashTask) =>
  raised.id !== closed.id && isLaterTransfersTask(raised) && !listsEveryPaymentOf(closed, raised.lateCashXeroPaymentIds);

/**
 * Whether `raised`, another later transfer's task on the payment, may hold the same money as `closed`.
 *
 * Raised by this release while `closed` stood as never arrived, it was sized with that task counting for nothing, so it
 * may be the real transfer. Not when it lists every payment `closed` recorded: then the mistake was still in Xero and
 * was taken off. Raised before that close or after the task was put back, it was sized beside it, and both stand. Its
 * key naming `closed` settles it, whatever the dates say: a key names only a task that counted for nothing just then,
 * and one an older server put back still does while a newer task may hold its money (`asOlderServerLeft`).
 *
 * An older server's was sized with `closed` counted whichever way it stood, so the task holds none of that money. But
 * the receipt it wrote is for all the cash no receipt held, and `closed`'s receipt has held nothing since that close.
 */
export function mayHoldMoneyOf(closed: ClosedTask, history: NeverArrivedHistory, raised: RaisedLateCashTask): boolean {
  if (!isAnotherTransferThan(closed, raised)) return false;
  if (raisedByOlderServer(raised)) return raised.createdAt >= history.closes[0].from;
  return namesAsNeverArrived(raised, closed.id) || stoodAsNeverArrived(history, raised.createdAt);
}

const oldestFirst = (a: RaisedLateCashTask, b: RaisedLateCashTask) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);

/**
 * Every one of the payment's tasks that may hold the money of `closed`, oldest first, for the settle and for Mark paid.
 * `histories` holds every task with `neverArrivedReceiptCents` set.
 *
 * Besides those `mayHoldMoneyOf` finds alone: one this release raised after an older server put `closed` back, while one
 * of these was standing. `closed` still counted for nothing then (`asOlderServerLeft`), so it may be for the same
 * transfer, whichever task its key names. Not once that other one was itself closed as never arrived: `closed` counted
 * again. Nor when it lists every payment `closed` recorded, whose cents were then taken off. The first is always one
 * `mayHoldMoneyOf` finds, so asking whether there is any needs only that.
 */
export function tasksThatMayHoldMoneyOf<Task extends RaisedLateCashTask>(closed: ClosedTask, histories: ReadonlyMap<string, NeverArrivedHistory>, tasks: readonly Task[]): Task[] {
  const history = histories.get(closed.id);
  if (!history) return [];
  return [...tasks].sort(oldestFirst).reduce<Task[]>((holders, raised) => {
    const raisedBesideOne = () =>
      isAnotherTransferThan(closed, raised) && !raisedByOlderServer(raised)
      && holders.some((holder) => !raisedByOlderServer(holder) && !stoodAsNeverArrived(histories.get(holder.id), raised.createdAt));
    return mayHoldMoneyOf(closed, history, raised) || raisedBesideOne() ? [...holders, raised] : holders;
  }, []);
}

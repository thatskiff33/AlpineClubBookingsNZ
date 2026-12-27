/**
 * WHAT A LATE BANK TRANSFER'S CLOSED TASK SAYS ABOUT THE CASH ON THE INVOICE NOW
 * (ALP-1136, `INV-PAY-188`). Pure, over rows the settle has read under its locks.
 *
 * An invoice's total cannot say whether it is the same money: a payment typed by
 * mistake and taken off again, then a real one of the same size, read alike. So a
 * task keeps the Xero ids the invoice listed when it was raised, and a closed one
 * asks whether every one of them is still listed.
 *
 * CLOSED AS "THE MONEY NEVER ARRIVED" (`neverArrivedReceiptCents` set). The task
 * dealt with no money. While its payments are still listed the mistake is still
 * in Xero, so its cents come off the invoice's cash. Once one is gone, or none
 * was recorded, nothing comes off and what is there is owed like any other. If
 * only another recorded payment went, that owes the mistake's cents again: one
 * more task, for an officer to close. The app pays nothing by itself.
 *
 * CLOSED AS "RAISED IN ERROR". It counts as dealt with for ever, because officers
 * are told to choose it when they gave the member credit by hand. So cash that
 * rests on such a task raises nothing. But once one of its payments is gone, or
 * none was recorded, the cash may be new money, and the officers are told once.
 */
import { ManualRefundTaskDismissalOutcome, ManualRefundTaskStatus, type ManualRefundTaskKind } from "@prisma/client";
import { type LateCashKeyAfter, laterCashHandBackOccurrenceKey, listsEveryPaymentOf } from "@/lib/late-cash-task-marks";
import type { LateCashClosedTaskNotice } from "@/lib/manual-settlement-reversal-event";
import { handBackRaisedCents, olderThan } from "@/lib/manual-refund-task-hand-back-journal";
import { isCancellationOwnHandBack, isLateCashHandBack } from "@/lib/manual-refund-task-hand-back-population";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { isNeverArrivedReceipt, neverArrivedReceiptCountedCorrections, reasonBeforeNeverArrived } from "@/lib/xero-inbound/ib-receipt-reasons";
import type { InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

/** The payment's tasks, as the settle reads them to size a later transfer. */
export const LATE_CASH_TASK_SELECT = {
  id: true,
  kind: true,
  status: true,
  occurrenceKey: true,
  partPaymentReviewPaymentId: true,
  amountCents: true,
  raisedAmountCents: true,
  reason: true,
  createdAt: true,
  completedAt: true,
  dismissalOutcome: true,
  lateCashXeroPaymentIds: true,
  lateCashReceiptId: true,
  neverArrivedReceiptCents: true,
} as const;

/** The cents of a lowered task that one refund request took. A list on its audit entry, not a map: audit redaction matches key names. */
export type RequestTook = { requestTaskId: string; cents: number };

export type LateCashTaskRow = {
  id: string;
  kind: ManualRefundTaskKind | null;
  status: ManualRefundTaskStatus;
  occurrenceKey: string | null;
  partPaymentReviewPaymentId: string | null;
  amountCents: number | null;
  raisedAmountCents: number | null;
  reason: string;
  createdAt: Date;
  completedAt: Date | null;
  dismissalOutcome: ManualRefundTaskDismissalOutcome | null;
  lateCashXeroPaymentIds: string[];
  lateCashReceiptId: string | null;
  neverArrivedReceiptCents: number | null;
  /** Read from its audit entries, not a column: since when its receipt has held nothing (`asOlderServerLeft`). */
  neverArrivedSince?: Date;
  /** Read from its audit entries too: the cents its put-backs took off it that refund requests had taken (`readRequestTook`). */
  requestTook?: RequestTook[];
};

type ReceiptRow = Parameters<typeof neverArrivedReceiptCountedCorrections>[0] & { id: string };

export const raisedCentsOf = (tasks: readonly LateCashTaskRow[]) => tasks.reduce((sum, task) => sum + handBackRaisedCents(task), 0);

export const isDismissed = (task: Pick<LateCashTaskRow, "status">) => task.status === ManualRefundTaskStatus.DISMISSED;

/**
 * Closed because its money never arrived. The status and outcome are asked too: an older server's reopen leaves the
 * figure on the task, open or closed again as something the club kept. One that server then closed again as raised in
 * error reads as never arrived here; the settle tells it apart by its audit entries (`asOlderServerLeft`).
 */
export const isClosedAsNeverArrived = (task: Pick<LateCashTaskRow, "status" | "dismissalOutcome" | "neverArrivedReceiptCents">) =>
  isDismissed(task) && task.dismissalOutcome === ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR && task.neverArrivedReceiptCents !== null;

/** The approved refund requests on the payment: one pays a dismissed hand-back's money after all. */
export const approvedAppeals = <T extends Pick<LateCashTaskRow, "kind" | "status" | "occurrenceKey">>(tasks: readonly T[]) => tasks.filter((task) => isRefundRequestHandBackTask(task) && !isDismissed(task));

/**
 * What refund requests took from the cancellation's own tasks that went back for less (ALP-1218): dealt with, whatever
 * became of the request. Not of a task closed as never arrived, which dealt with no money. `tasks` are oldest first.
 *
 * A request pays first the closed tasks it came after: their cents count whole already, so only what it has left can be
 * money of its own. A task closed since the request answers for its own money, and takes nothing from this. A request
 * closed now, that took nothing, pays none of them.
 */
export function requestTookCentsOf(tasks: readonly LateCashTaskRow[]): number {
  const own = tasks.filter((task) => isCancellationOwnHandBack(task) && !isClosedAsNeverArrived(task));
  const took = own.flatMap((task) => task.requestTook ?? []);
  let tookCents = 0;
  let paidClosedCents = 0;
  for (const request of tasks.filter(isRefundRequestHandBackTask)) {
    const ofRequest = took.filter((row) => row.requestTaskId === request.id);
    if (isDismissed(request) && ofRequest.length === 0) continue;
    const closedBeforeCents = raisedCentsOf(own.filter((task) => isDismissed(task) && closedAt(task).createdAt <= request.createdAt));
    const paysClosedCents = Math.min(handBackRaisedCents(request), Math.max(0, closedBeforeCents - paidClosedCents));
    paidClosedCents += paysClosedCents;
    tookCents += Math.min(ofRequest.reduce((sum, { cents }) => sum + cents, 0), handBackRaisedCents(request) - paysClosedCents);
  }
  return tookCents;
}

/** Whether the invoice still lists every payment it did when the task was raised. False when either list is unknown. */
function stillListed(task: LateCashTaskRow, listedIds: readonly string[] | null): boolean {
  return listedIds !== null && listsEveryPaymentOf(task, listedIds);
}

const listedIdsOf = (cash: InvoiceCash) => cash.listedIds ?? null;

/**
 * The cents of a transfer that never arrived. Never less than its receipt held: a reopen may have lowered the task
 * (`reopenForLess`), and the receipt left the books whole. One kept at the stored figure also held the invoice's
 * corrections, which are no cash.
 */
function mistakeCents(task: LateCashTaskRow, receipts: readonly ReceiptRow[], listedCorrectionCents: number): number {
  const receipt = receipts.find((row) => row.id === task.lateCashReceiptId);
  const receiptCents = (task.neverArrivedReceiptCents ?? 0) - (receipt && neverArrivedReceiptCountedCorrections(receipt) ? listedCorrectionCents : 0);
  return Math.max(handBackRaisedCents(task), receiptCents);
}

/** Cents on the invoice that officers said never arrived, their payments all still listed: the mistake is still in Xero. */
export function mistakeStillListedCents(input: { tasks: readonly LateCashTaskRow[]; receipts: readonly ReceiptRow[]; cash: InvoiceCash; listedCorrectionCents: number }): number {
  const { tasks, receipts, cash, listedCorrectionCents } = input;
  return tasks
    .filter((task) => isClosedAsNeverArrived(task) && stillListed(task, listedIdsOf(cash)))
    .reduce((sum, task) => sum + mistakeCents(task, receipts, listedCorrectionCents), 0);
}

const closedAt = (task: LateCashTaskRow) => ({ id: task.id, createdAt: task.completedAt ?? task.createdAt });

/**
 * The task closed as never arrived LAST, whichever was raised first, is named in the next task's key: that close is
 * what made its cents unaccounted for, so the same total can raise one again.
 */
function latestNeverArrivedClose(tasks: readonly LateCashTaskRow[]): ReturnType<typeof closedAt> | null {
  return tasks.filter(isClosedAsNeverArrived).map(closedAt).reduce<ReturnType<typeof closedAt> | null>((latest, task) => (latest === null || olderThan(latest, task) ? task : latest), null);
}

/**
 * What the next key names when `holder` has this one, or null when the holder answers for the cash there now. One raised
 * before `uncountedAt` cannot: a task put back and closed as never arrived again uncounts its cents a second time, and
 * the holder was sized while they still counted.
 */
function pastHolder(holder: LateCashTaskRow, listedIds: readonly string[] | null, uncountedAt: Date | undefined): LateCashKeyAfter | null {
  if (isClosedAsNeverArrived(holder)) return { neverArrived: holder.id };
  if (uncountedAt && holder.createdAt < uncountedAt) return { paymentsChanged: holder.id };
  // One with no payments recorded cannot say, so it answers: owing nothing is the safe reading.
  return listedIds !== null && holder.lateCashXeroPaymentIds.length > 0 && !stillListed(holder, listedIds) ? { paymentsChanged: holder.id } : null;
}

/**
 * The next task's key. Once a task was closed as never arrived, a total can come round again as other money: a mistake
 * left in Xero counted towards an earlier total, and now it is gone and a real payment of its size is there. So a key
 * is not the end of it when its task never arrived either, was raised before the latest such close whose payments are no
 * longer all listed, or are not known, or was raised for payments the invoice no longer lists: the key then names that
 * task, and what is owed is still only the cash above everything dealt with. A close whose payments are all still listed
 * uncounts nothing new, because its cents come off the invoice's cash as well.
 *
 * With none closed so, one key for each total stands, whatever the payments: nothing a task was raised for has been
 * uncounted, so a total held already can only owe again what an officer's reopen lowered it by, and only the part of
 * that which no refund request took (`requestTookCentsOf`).
 */
export function nextLaterCashOccurrenceKey(tasks: readonly LateCashTaskRow[], paymentId: string, cash: InvoiceCash): string {
  const latest = latestNeverArrivedClose(tasks);
  if (latest === null) return laterCashHandBackOccurrenceKey(paymentId, cash.knownCents, null);
  const listedIds = listedIdsOf(cash);
  const uncountedAt = latestNeverArrivedClose(tasks.filter((task) => !stillListed(task, listedIds)))?.createdAt;
  let after: LateCashKeyAfter | null = { neverArrived: latest.id };
  let key = "";
  while (after !== null) {
    key = laterCashHandBackOccurrenceKey(paymentId, cash.knownCents, after);
    const holder = tasks.find((task) => task.occurrenceKey === key);
    after = holder ? pastHolder(holder, listedIds, uncountedAt) : null;
  }
  return key;
}

/**
 * The payment's receipts, with each one an older server left at 0 reading as holding its cents again: `putBackCents` by
 * receipt (`asOlderServerLeft`). Otherwise the next transfer's receipt would be written for those cents too.
 */
export function receiptsAsPutBack<R extends { id: string; amountCents: number; reason: string | null }>(receipts: readonly R[], putBackCents: ReadonlyMap<string, number>): R[] {
  return receipts.map((row) => {
    const cents = isNeverArrivedReceipt(row) ? putBackCents.get(row.id) : undefined;
    return cents ? { ...row, amountCents: cents, reason: reasonBeforeNeverArrived(row.reason) } : row;
  });
}

/**
 * The cash that rests only on tasks closed as "Raised in error" whose payments
 * have changed since, or were never recorded; null when none does. `cashCents` is
 * this booking's share, `handledCents` everything dealt with, both as the settle
 * sized them. Cents an approved refund request covers are not in question: it
 * covers first what it took from a task put back for less, as the settle counts it.
 */
export function restingOnClosedTasks(input: { tasks: readonly LateCashTaskRow[]; cash: InvoiceCash; cashCents: number; handledCents: number }): LateCashClosedTaskNotice | null {
  const { tasks, cash, cashCents, handledCents } = input;
  const closed = tasks.filter((task) => isCancellationOwnHandBack(task) && isDismissed(task) && !isClosedAsNeverArrived(task));
  const changed = closed.filter(
    (task) => isLateCashHandBack(task) && task.dismissalOutcome === ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR && !stillListed(task, listedIdsOf(cash)),
  );
  const uncoveredCents = Math.min(raisedCentsOf(changed), Math.max(0, raisedCentsOf(closed) + requestTookCentsOf(tasks) - raisedCentsOf(approvedAppeals(tasks))));
  const restingCents = Math.min(cashCents, handledCents) - (handledCents - uncoveredCents);
  if (restingCents <= 0) return null;
  return { taskIds: changed.map((task) => task.id), taskCents: raisedCentsOf(changed), restingCents, listedIds: cash.listedIds ? [...cash.listedIds] : null };
}

/** Whether a payment an earlier notice listed is gone now, so a higher total is not simply more money on top. */
export function toldPaymentGone(resting: LateCashClosedTaskNotice, told: readonly LateCashClosedTaskNotice[]): boolean {
  return told.some((notice) => notice.listedIds?.some((id) => resting.listedIds?.includes(id) === false) ?? false);
}

/**
 * Whether these resting cents still have to be told. Not when an earlier notice
 * told of as much and every payment it listed is still there. Otherwise only for
 * a payment no earlier notice listed or, with the ids unknown, a total above the
 * highest told: a payment taken off the invoice brings no new money.
 */
export function restingStillToTell(resting: LateCashClosedTaskNotice, invoiceCashCents: number, told: readonly (LateCashClosedTaskNotice & { invoiceCashCents: number })[]): boolean {
  const { listedIds, restingCents } = resting;
  if (listedIds === null) return told.every((notice) => invoiceCashCents > notice.invoiceCashCents);
  if (told.some((notice) => notice.restingCents >= restingCents && notice.listedIds?.every((id) => listedIds.includes(id)))) return false;
  const toldIds = new Set(told.flatMap((notice) => notice.listedIds ?? []));
  return listedIds.some((id) => !toldIds.has(id));
}

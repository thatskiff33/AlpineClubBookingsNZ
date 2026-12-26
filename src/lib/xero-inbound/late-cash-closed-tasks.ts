/**
 * WHAT A LATE BANK TRANSFER'S CLOSED TASK SAYS ABOUT THE CASH ON THE INVOICE NOW
 * (ALP-1136, `INV-PAY-186`). Pure, over rows the settle has read under its locks.
 *
 * An invoice's total cannot say whether it is the same money: a payment typed by
 * mistake and taken off again, then a real one of the same size, read alike. So a
 * task keeps the Xero ids the invoice listed when it was raised, and a closed one
 * asks whether every one of them is still listed.
 *
 * CLOSED AS "THE MONEY NEVER ARRIVED" (`neverArrivedReceiptCents` set). The task
 * dealt with no money. While its payments are still listed the mistake is still
 * in Xero, so its cents come off the invoice's cash. Once one is gone, or none
 * was recorded, nothing comes off and what is there is owed like any other: at
 * worst one more task to close, never a second payment by itself.
 *
 * CLOSED AS "RAISED IN ERROR". It counts as dealt with for ever, because officers
 * are told to choose it when they gave the member credit by hand. So cash that
 * rests on such a task raises nothing. But once one of its payments is gone, or
 * none was recorded, the cash may be new money, and the officers are told once.
 */
import { ManualRefundTaskDismissalOutcome, ManualRefundTaskStatus, type ManualRefundTaskKind } from "@prisma/client";
import type { LateCashClosedTaskNotice } from "@/lib/manual-settlement-reversal-event";
import { handBackRaisedCents, olderThan } from "@/lib/manual-refund-task-hand-back-journal";
import { isCancellationOwnHandBack, isLateCashHandBack } from "@/lib/manual-refund-task-hand-back-population";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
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
  dismissalOutcome: true,
  lateCashXeroPaymentIds: true,
  neverArrivedReceiptCents: true,
} as const;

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
  dismissalOutcome: ManualRefundTaskDismissalOutcome | null;
  lateCashXeroPaymentIds: string[];
  neverArrivedReceiptCents: number | null;
};

export const raisedCentsOf = (tasks: readonly LateCashTaskRow[]) => tasks.reduce((sum, task) => sum + handBackRaisedCents(task), 0);

export const isDismissed = (task: Pick<LateCashTaskRow, "status">) => task.status === ManualRefundTaskStatus.DISMISSED;

/**
 * Closed because its money never arrived. The status and outcome are asked too: an older server's reopen leaves the
 * figure on the task, open or closed again as something the club kept.
 */
export const isClosedAsNeverArrived = (task: Pick<LateCashTaskRow, "status" | "dismissalOutcome" | "neverArrivedReceiptCents">) =>
  isDismissed(task) && task.dismissalOutcome === ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR && task.neverArrivedReceiptCents !== null;

/** The approved refund requests on the payment: one pays a dismissed hand-back's money after all. */
export const approvedAppeals = (tasks: readonly LateCashTaskRow[]) => tasks.filter((task) => isRefundRequestHandBackTask(task) && !isDismissed(task));

/** Whether the invoice still lists every payment it did when the task was raised. False when either list is unknown. */
function stillListed(task: LateCashTaskRow, listedIds: readonly string[] | null): boolean {
  return listedIds !== null && task.lateCashXeroPaymentIds.length > 0 && task.lateCashXeroPaymentIds.every((id) => listedIds.includes(id));
}

const listedIdsOf = (cash: InvoiceCash) => cash.listedIds ?? null;

/** Cents on the invoice that officers said never arrived, their payments all still listed: the mistake is still in Xero. */
export function mistakeStillListedCents(tasks: readonly LateCashTaskRow[], cash: InvoiceCash): number {
  return raisedCentsOf(tasks.filter((task) => isClosedAsNeverArrived(task) && stillListed(task, listedIdsOf(cash))));
}

/** The task latest closed as never arrived is named in the next task's key, so the same total can raise one again. */
export function latestNeverArrivedTaskId(tasks: readonly LateCashTaskRow[]): string | null {
  return tasks.filter(isClosedAsNeverArrived).reduce<LateCashTaskRow | null>((latest, task) => (latest === null || olderThan(latest, task) ? task : latest), null)?.id ?? null;
}

/**
 * The cash that rests only on tasks closed as "Raised in error" whose payments
 * have changed since, or were never recorded; null when none does. `cashCents` is
 * this booking's share, `handledCents` everything dealt with, both as the settle
 * sized them. Cents an approved refund request covers are not in question.
 */
export function restingOnClosedTasks(input: { tasks: readonly LateCashTaskRow[]; cash: InvoiceCash; cashCents: number; handledCents: number }): LateCashClosedTaskNotice | null {
  const { tasks, cash, cashCents, handledCents } = input;
  const closed = tasks.filter((task) => isCancellationOwnHandBack(task) && isDismissed(task) && !isClosedAsNeverArrived(task));
  const changed = closed.filter(
    (task) => isLateCashHandBack(task) && task.dismissalOutcome === ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR && !stillListed(task, listedIdsOf(cash)),
  );
  const uncoveredCents = Math.min(raisedCentsOf(changed), Math.max(0, raisedCentsOf(closed) - raisedCentsOf(approvedAppeals(tasks))));
  const restingCents = Math.min(cashCents, handledCents) - (handledCents - uncoveredCents);
  if (restingCents <= 0) return null;
  return { taskIds: changed.map((task) => task.id), taskCents: raisedCentsOf(changed), restingCents, listedIds: cash.listedIds ? [...cash.listedIds] : null };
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

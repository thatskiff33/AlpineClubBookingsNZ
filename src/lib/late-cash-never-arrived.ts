/**
 * A LATE BANK TRANSFER THAT NEVER ARRIVED (ALP-1136, `INV-PAY-186`). Xero showed
 * a payment that was a mistake, so the app wrote a receipt for it and a task to
 * give the money back. An officer who closes that task as "The money never
 * arrived" takes both out: the refund debt is withdrawn
 * (`recordHandBackDismissal`) and the receipt is set to 0 here, so Net Collected,
 * the payment and the journal stop counting money the club never had.
 *
 * SET TO 0, NEVER DELETED OR FAILED. The receipt keeps its row and its captured
 * status, with a reason of its own (`IB_NEVER_ARRIVED_REASON`): the payment stays
 * settled, so the next transfer is read as a later one and owed back by a task
 * (`later-cash-hand-back.ts`), and a reopen can put the cents back on the row.
 *
 * WHICH RECEIPT. The one the task names. A task whose receipts held the cash
 * already wrote none, so there is nothing to set to 0. One raised before receipts
 * were recorded has to have a single unrefunded receipt of its own amount.
 *
 * Every function runs in the caller's transaction, which holds `lock(1)`, the
 * booking row and the Payment row, and takes no key of its own (`INV-LOCK-002`):
 * the reconcile re-takes the Payment row it holds.
 */
import { ManualRefundTaskStatus, PaymentStatus, PaymentTransactionKind, PaymentSource, type Prisma } from "@prisma/client";
import { mayHoldMoneyOf, raisedByOlderServer, type RaisedLateCashTask, readNeverArrivedHistories } from "@/lib/late-cash-never-arrived-history";
import { isLaterTransfersTask, LATER_CASH_HAND_BACK_KEY_PREFIX, listsEveryPaymentOf } from "@/lib/late-cash-task-marks";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import {
  HAND_BACK_NEVER_ARRIVED_PAID_BACK, HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN, MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE, MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE,
  REOPEN_NEWER_LATE_CASH_TASK_MESSAGE,
} from "@/lib/manual-refund-task-dismiss-reason-copy";
import { handBackRaisedCents } from "@/lib/manual-refund-task-hand-back-journal";
import { postBookingReceipts, type BookingJournalContext } from "@/lib/member-money/doors";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { reconcilePaymentAggregates } from "@/lib/payment-transactions";
import { IB_LATER_CASH_REASON, isNeverArrivedReceipt, neverArrivedReceiptReason, reasonBeforeNeverArrived } from "@/lib/xero-inbound/ib-receipt-reasons";
import { settledByOlderServer } from "@/lib/xero-inbound/late-cash-older-server";
import { foldCorrectionBesideHandBack } from "@/lib/xero-inbound/organisation-hand-back-fold";

type LateCashTask = {
  id: string;
  paymentId: string | null;
  occurrenceKey: string | null;
  amountCents: number | null;
  raisedAmountCents: number | null;
  lateCashXeroPaymentIds: readonly string[];
  lateCashReceiptId: string | null;
};

/** What the task's claim records: the receipt's cents before they are taken out, or 0 when the task wrote none. */
export type NeverArrivedReceipt = { receiptId: string | null; cents: number };

const receiptUnknown = () => new ManualBookingPaymentError(HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN, 409);

/**
 * The receipt this task's money was recorded on, before the claim. Refuses when it
 * cannot be told, or when any of it has been paid back.
 *
 * Refunded cents alone are not money paid back: an organisation's first receipt
 * may carry an invoice correction folded into it (`foldCorrectionBesideHandBack`),
 * which goes out with it. Every refund a person made of a bank-transfer receipt on
 * a cancelled booking is a task marked paid, so one of those on the payment says so,
 * unless this is that first receipt and a later transfer's own, which never holds a
 * correction, shows all of that task's money.
 */
export async function findNeverArrivedReceipt(tx: Prisma.TransactionClient, task: LateCashTask): Promise<NeverArrivedReceipt> {
  const { paymentId } = task;
  if (paymentId === null) throw receiptUnknown();
  if (task.lateCashReceiptId === null && task.lateCashXeroPaymentIds.length > 0) return { receiptId: null, cents: 0 };
  const captured = await tx.paymentTransaction.findMany({
    where: { paymentId, kind: PaymentTransactionKind.PRIMARY, source: PaymentSource.INTERNET_BANKING, status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } },
    select: { id: true, amountCents: true, refundedAmountCents: true, reason: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const receipts = captured.filter((row) => !isNeverArrivedReceipt(row));
  const named = task.lateCashReceiptId === null ? await unnamedReceiptOf(tx, { ...task, paymentId }, receipts) : receipts.find((row) => row.id === task.lateCashReceiptId);
  if (!named) throw receiptUnknown();
  if (named.refundedAmountCents > 0) {
    const paid = await tx.manualRefundTask.findMany({ where: { paymentId, status: ManualRefundTaskStatus.COMPLETED }, select: { amountCents: true, lateCashReceiptId: true } });
    const onItsOwnReceipt = (other: (typeof paid)[number]) =>
      receipts.some((row) => row.id !== named.id && row.id === other.lateCashReceiptId && other.amountCents !== null && row.refundedAmountCents >= other.amountCents);
    if (paid.length > 0 && (isLaterTransfersTask(task) || !paid.every(onItsOwnReceipt))) throw new ManualBookingPaymentError(HAND_BACK_NEVER_ARRIVED_PAID_BACK, 409);
  }
  return { receiptId: named.id, cents: named.amountCents };
}

/** A task raised before receipts were recorded: the one unrefunded receipt of its amount that no other task names, or none. */
async function unnamedReceiptOf<R extends { id: string; amountCents: number; refundedAmountCents: number; reason: string | null }>(
  tx: Prisma.TransactionClient,
  task: LateCashTask & { paymentId: string },
  receipts: readonly R[],
): Promise<R | undefined> {
  const others = await tx.manualRefundTask.findMany({ where: { paymentId: task.paymentId, lateCashReceiptId: { not: null } }, select: { lateCashReceiptId: true } });
  const named = new Set(others.map((other) => other.lateCashReceiptId));
  const matches = receipts.filter((row) =>
    row.amountCents === handBackRaisedCents(task) && row.refundedAmountCents === 0 && !named.has(row.id) && (!isLaterTransfersTask(task) || row.reason === IB_LATER_CASH_REASON));
  return matches.length === 1 ? matches[0] : undefined;
}

const isOpenTask = (task: { status: ManualRefundTaskStatus }) => task.status === ManualRefundTaskStatus.OPEN;

/**
 * The receipts the payment's other tasks were raised with, but for those already
 * paid. A refund goes on them last, and in this order: its own receipt may not be
 * known (an approved refund request, a task raised before receipts were recorded),
 * and one that lands on another transfer's receipt would stop that transfer being
 * closed as money that never arrived. A dismissed task can only be closed so once
 * it is put back, so the receipts of open ones come after its own.
 */
export async function receiptsOfOtherUnpaidTasks(tx: Prisma.TransactionClient, input: { taskId: string; paymentId: string }): Promise<string[]> {
  const others = await tx.manualRefundTask.findMany({
    where: { paymentId: input.paymentId, id: { not: input.taskId }, status: { not: ManualRefundTaskStatus.COMPLETED }, lateCashReceiptId: { not: null } },
    select: { status: true, lateCashReceiptId: true },
  });
  const [open, dismissed] = [others.filter(isOpenTask), others.filter((other) => !isOpenTask(other))];
  return [...dismissed, ...open].flatMap((other) => other.lateCashReceiptId ?? []);
}

/** The payment's columns, then the journal, from the rows as they now stand. */
async function recount(tx: Prisma.TransactionClient, journal: BookingJournalContext, paymentId: string): Promise<void> {
  await reconcilePaymentAggregates({ paymentId, store: tx });
  await postBookingReceipts(tx, journal, { paymentId });
}

/** After the claim and the debt's withdrawal: the receipt holds nothing. A task that wrote no receipt changes none. */
export async function takeNeverArrivedReceiptOut(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: { task: LateCashTask; receipt: NeverArrivedReceipt }): Promise<void> {
  const { receiptId } = input.receipt;
  if (receiptId === null || input.task.paymentId === null) return;
  const { reason } = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: receiptId }, select: { reason: true } });
  await tx.paymentTransaction.update({
    where: { id: receiptId },
    data: { amountCents: 0, refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED, reason: neverArrivedReceiptReason(reason) },
  });
  await recount(tx, journal, input.task.paymentId);
}

/**
 * The money arrived after all: the receipt holds its cents again, under its own
 * reason. An organisation's first receipt also takes back the invoice correction
 * that was folded into it. Nothing to do for a task that set no receipt to 0.
 */
export async function putNeverArrivedReceiptBack(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  task: Pick<LateCashTask, "paymentId" | "occurrenceKey" | "amountCents" | "lateCashReceiptId"> & { neverArrivedReceiptCents: number | null },
): Promise<void> {
  const { paymentId, lateCashReceiptId, neverArrivedReceiptCents } = task;
  if (!neverArrivedReceiptCents || lateCashReceiptId === null || paymentId === null) return;
  const { reason } = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: lateCashReceiptId }, select: { reason: true } });
  await tx.paymentTransaction.update({
    where: { id: lateCashReceiptId },
    data: { amountCents: neverArrivedReceiptCents, status: PaymentStatus.SUCCEEDED, reason: reasonBeforeNeverArrived(reason) },
  });
  if (!isLaterTransfersTask(task)) {
    await reconcilePaymentAggregates({ paymentId, store: tx });
    await foldCorrectionBesideHandBack(tx, { paymentId, handBackCents: task.amountCents ?? 0 });
  }
  await recount(tx, journal, paymentId);
}

/** The payment's tasks for later transfers, as `mayHoldMoneyOf` asks about them. */
const LATER_TRANSFERS_TASK_SELECT = { id: true, occurrenceKey: true, createdAt: true, lateCashXeroPaymentIds: true, lateCashReceiptId: true } as const;

type ClosedNeverArrivedTask = { id: string; paymentId: string | null; createdAt: Date; completedAt: Date | null; lateCashXeroPaymentIds: readonly string[] };

type PayableLateCashTask = RaisedLateCashTask & { paymentId: string | null; amountCents: number | null; raisedAmountCents: number | null };

/** Whether another task on the payment may hold the money of this one, closed as never arrived, so the two can't both be owed (`mayHoldMoneyOf`). */
export async function newerLateCashTaskMayHoldMoneyOf(tx: Prisma.TransactionClient, task: ClosedNeverArrivedTask): Promise<boolean> {
  if (task.paymentId === null) return false;
  const others = await tx.manualRefundTask.findMany({
    where: { paymentId: task.paymentId, id: { not: task.id }, occurrenceKey: { startsWith: LATER_CASH_HAND_BACK_KEY_PREFIX } },
    select: LATER_TRANSFERS_TASK_SELECT,
  });
  if (others.length === 0) return false;
  const history = (await readNeverArrivedHistories(tx, [task])).get(task.id)!;
  return others.some((other) => mayHoldMoneyOf(task, history, other));
}

/** The reopen's refusal while a newer task may hold this one's money. */
export async function refuseIfNewerLateCashTask(tx: Prisma.TransactionClient, task: ClosedNeverArrivedTask): Promise<void> {
  if (await newerLateCashTaskMayHoldMoneyOf(tx, task)) throw new ManualBookingPaymentError(REOPEN_NEWER_LATE_CASH_TASK_MESSAGE, 409);
}

/**
 * The other side of that refusal, for what an older server did during an upgrade or a rollback: it put a task closed as
 * never arrived back and then settled it another way (`settledByOlderServer`). FAIL SAFE. Where a newer task of this
 * release may hold that one's money, the app does not return it a second time, marked paid or given as account credit:
 *
 * - not on that newer task (the same rule, from its side);
 * - nor on any task raised since. The settled one counted for nothing when it was sized (`asOlderServerLeft`), so it may
 *   be for the same transfer. One that lists every payment the settled one did had those cents taken off, and is paid.
 *
 * So one raised since for money that is plainly owed is refused too: nothing on it tells the two apart. One an older
 * server raised was sized with the settled one counted, holds none of its money, and is paid. Asked before the claim,
 * under the completion's `lock(1)`.
 */
export async function refuseIfOlderServerSettledSameMoney(tx: Prisma.TransactionClient, task: PayableLateCashTask): Promise<void> {
  const { paymentId } = task;
  if (paymentId === null || !isLaterTransfersTask(task) || raisedByOlderServer(task)) return;
  const others = { paymentId, id: { not: task.id } };
  const closed = await tx.manualRefundTask.findMany({
    where: { ...others, status: { not: ManualRefundTaskStatus.OPEN }, neverArrivedReceiptCents: { not: null } },
    select: { id: true, status: true, dismissalOutcome: true, neverArrivedReceiptCents: true, amountCents: true, raisedAmountCents: true, createdAt: true, completedAt: true, lateCashXeroPaymentIds: true },
  });
  const histories = await readNeverArrivedHistories(tx, closed);
  const settled = closed.filter((older) => settledByOlderServer(older, histories.get(older.id)));
  if (settled.length === 0) return;
  const newer = await tx.manualRefundTask.findMany({ where: { ...others, occurrenceKey: { startsWith: LATER_CASH_HAND_BACK_KEY_PREFIX } }, select: LATER_TRANSFERS_TASK_SELECT });
  const mayHold = (older: (typeof settled)[number], raised: RaisedLateCashTask) => !raisedByOlderServer(raised) && mayHoldMoneyOf(older, histories.get(older.id)!, raised);
  const raisedSinceAHolder = (older: (typeof settled)[number]) =>
    !listsEveryPaymentOf(older, task.lateCashXeroPaymentIds) && newer.some((other) => other.createdAt <= task.createdAt && mayHold(older, other));
  const [first, ...rest] = settled.filter((older) => mayHold(older, task) || raisedSinceAHolder(older));
  if (!first) return;
  // The officer can settle it from the bank statement only where each side is one refund of one amount.
  const sameAmountPaid = rest.length === 0 && first.status === ManualRefundTaskStatus.COMPLETED && !raisedSinceAHolder(first)
    && first.amountCents === task.amountCents && handBackRaisedCents(first) === handBackRaisedCents(task);
  throw new ManualBookingPaymentError(sameAmountPaid ? MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE : MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE, 409);
}

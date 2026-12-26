/**
 * A LATER bank transfer on the invoice of a cancelled booking (ALP-1117,
 * `INV-PAY-025`).
 *
 * The first transfer to reach a booking that cannot be kept is credited to its
 * member, or owed back to its organisation by a hand-back task, for the cash
 * Xero then reported. The payment is settled from then on, so more cash on the
 * same invoice reaches no arm that credits or owes anything. This rule owes it:
 * whoever owned the booking, by one `ManualRefundTask`, never by account credit,
 * because an officer has to see what was already put right by hand.
 *
 * WHAT IS OWED. The invoice's cash, once Xero gives it in full, less what other
 * bookings on the invoice were credited, less what this cancellation already
 * credited or handed back. Never a figure capped at the payment's own amount:
 * the first settle may have written that amount down to the first transfer.
 *
 * ONLY LATE CASH. It acts only when an earlier transfer is on record as late: a
 * late-cash credit, or a late-cash task. A booking paid and then cancelled has
 * neither, so its replayed invoice is old money the cancel settled under policy.
 *
 * ONCE. A task is keyed on the payment and the invoice's cash total, looked up
 * in any status, so the same total raises one task ever; and what a task was
 * raised for counts as handed back, so a new total owes only what is new.
 *
 * THE RECEIPT. The transfer is recorded as a further PRIMARY receipt, so closing
 * the task finds cash to give back, and the journal funds the refund from it. A
 * receipt kept at the stored figure may hold some of that cash already, so only
 * what the receipts lack is written.
 */
import { ManualRefundTaskKind, ManualRefundTaskStatus, PaymentSource, PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { sumInternetBankingMintedCentsForBookings } from "@/lib/internet-banking-late-cash-credit";
import { retirePendingClearingNote } from "@/lib/invoice-clearing-note-evidence";
import { LATER_CASH_HAND_BACK_KEY_PREFIX, laterCashHandBackOccurrenceKey } from "@/lib/late-cash-task-marks";
import logger from "@/lib/logger";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { handBackRaisedCents } from "@/lib/manual-refund-task-hand-back-journal";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { postHandBackObligation, type resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { reconcilePaymentAggregates } from "@/lib/payment-transactions";
import { formatCents } from "@/lib/utils";
import { IB_LATER_CASH_REASON, isCapturedInternetBankingPrimary, isStoredFigureBankReceipt, receiptCountsInvoiceCorrections } from "@/lib/xero-inbound/ib-receipt-reasons";
import { ORGANISATION_LATE_CASH_MARK } from "@/lib/xero-inbound/organisation-hand-back";
import type { AppliedCreditNote, InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

export type LaterCash = {
  /** What this delivery newly owes back, by the task it raised. */
  cents: number;
  invoiceCashCents: number;
  alreadyHandledCents: number;
  /** The receipt written for the transfer, or null when the receipts held its cash already. */
  receiptId: string | null;
};

type HandBackTaskRow = {
  kind: ManualRefundTaskKind | null;
  status: ManualRefundTaskStatus;
  occurrenceKey: string | null;
  partPaymentReviewPaymentId: string | null;
  amountCents: number | null;
  raisedAmountCents: number | null;
  reason: string;
};

type ReceiptRow = { kind: PaymentTransactionKind; source: PaymentSource; status: PaymentStatus; reason: string | null; amountCents: number };

const sumCents = (cents: readonly number[]) => cents.reduce((sum, value) => sum + value, 0);

/** A task raised because a transfer arrived too late: a later one's, by its key, or an organisation's first, by its words. */
function isLateCashTask(task: HandBackTaskRow): boolean {
  return (task.occurrenceKey?.startsWith(LATER_CASH_HAND_BACK_KEY_PREFIX) ?? false) || task.reason.includes(ORGANISATION_LATE_CASH_MARK);
}

/**
 * What this cancellation already credited or handed back, or null when no
 * earlier transfer is on record as late. Pure, over rows the caller has read.
 *
 * A cancellation's own hand-back counts whatever its status: an officer who
 * dismissed it answered for that money. No other task on the payment does: a card
 * payment captured late, say, is not this invoice's cash. An approved refund request pays a
 * dismissed hand-back's money after all, so of those two only the larger counts.
 * An officer's reopen may have lowered a task, with the rest already returned,
 * so when every receipt was sized from the invoice's cash the figure is never
 * less than those receipts. (A receipt kept at the stored figure cannot say.)
 */
export function lateCashHandledCents(input: { creditedCents: number; tasks: readonly HandBackTaskRow[]; receipts: readonly ReceiptRow[] }): number | null {
  const { creditedCents, tasks, receipts } = input;
  const own = tasks.filter(isCancellationOwnHandBack);
  if (creditedCents === 0 && !own.some(isLateCashTask)) return null;
  const raised = (rows: readonly HandBackTaskRow[]) => sumCents(rows.map(handBackRaisedCents));
  const dismissed = (task: HandBackTaskRow) => task.status === ManualRefundTaskStatus.DISMISSED;
  const appeals = tasks.filter((task) => isRefundRequestHandBackTask(task) && !dismissed(task));
  const recorded = creditedCents + raised(own.filter((task) => !dismissed(task))) + Math.max(raised(own.filter(dismissed)), raised(appeals));
  return receipts.some(isStoredFigureBankReceipt) ? recorded : Math.max(recorded, receivedCents(receipts));
}

const receivedCents = (receipts: readonly ReceiptRow[]) => sumCents(receipts.filter(isCapturedInternetBankingPrimary).map((row) => row.amountCents));

/**
 * The part of this booking's cash no receipt holds yet. A receipt kept at the
 * stored figure still includes the invoice corrections, which are no cash.
 */
export function unreceiptedCents(input: { bookingCashCents: number; receipts: readonly ReceiptRow[]; listedCorrectionCents: number }): number {
  const correctionCents = receiptCountsInvoiceCorrections(input.receipts) ? input.listedCorrectionCents : 0;
  return Math.max(0, input.bookingCashCents - Math.max(0, receivedCents(input.receipts) - correctionCents));
}

function taskReason(bookingId: string): string {
  return `Booking ${storedShortBookingId(bookingId)} was cancelled, and an earlier bank transfer for it was already credited or owed back. Its Xero invoice now shows more money than was dealt with: this task is for the difference. Return it by hand. Check the invoice in Xero and the bank statement first. If the extra was already sent back, close this task as "${HAND_BACK_DISMISS_REASON_COPY["paid-another-way"].label}"; if it was already added as account credit by hand, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}".`.slice(
    0,
    MANUAL_REFUND_TASK_REASON_MAX,
  );
}

/**
 * Owe a later transfer back, or answer null when nothing new is owed. Runs in
 * the settle's transaction, which holds `lock(1)`, the lodge key, the owner's
 * credit key and the Payment row, so two deliveries of one report take turns and
 * the second reads the first's task. It takes no further lock: the reconcile
 * re-locks the Payment row it holds.
 */
export async function oweLaterCashAfterCancel(
  tx: Prisma.TransactionClient,
  input: {
    payment: { id: string; bookingId: string; reference: string | null };
    journal: Awaited<ReturnType<typeof resolveBookingMoneyPostingContext>> | null;
    invoice: { id: string; number: string | null };
    cash: InvoiceCash;
    /** Credited for the other bookings matched to this invoice, out of the same cash. */
    otherBookingsCents: number;
    listedCorrections: readonly AppliedCreditNote[];
  },
): Promise<LaterCash | null> {
  const { payment, journal, invoice, cash } = input;
  if (!cash.complete) return null;
  const bookingCashCents = cash.knownCents - input.otherBookingsCents;
  const tasks = await tx.manualRefundTask.findMany({
    where: { bookingId: payment.bookingId, paymentId: payment.id },
    select: { kind: true, status: true, occurrenceKey: true, partPaymentReviewPaymentId: true, amountCents: true, raisedAmountCents: true, reason: true },
  });
  const receipts = await tx.paymentTransaction.findMany({
    where: { paymentId: payment.id },
    select: { kind: true, source: true, status: true, reason: true, amountCents: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const creditedCents = await sumInternetBankingMintedCentsForBookings(tx, [payment.bookingId]);
  const alreadyHandledCents = lateCashHandledCents({ creditedCents, tasks, receipts });
  if (alreadyHandledCents === null) return null;
  const cents = bookingCashCents - alreadyHandledCents;
  const occurrenceKey = laterCashHandBackOccurrenceKey(payment.id, cash.knownCents);
  if (cents <= 0 || tasks.some((task) => task.occurrenceKey === occurrenceKey)) return null;

  const receiptCents = unreceiptedCents({ bookingCashCents, receipts, listedCorrectionCents: sumCents(input.listedCorrections.map((note) => note.appliedCents)) });
  const receipt = receiptCents > 0
    ? await tx.paymentTransaction.create({
        data: {
          paymentId: payment.id,
          kind: PaymentTransactionKind.PRIMARY,
          source: PaymentSource.INTERNET_BANKING,
          xeroInvoiceId: invoice.id,
          xeroInvoiceNumber: invoice.number,
          reference: payment.reference ?? undefined,
          amountCents: receiptCents,
          status: PaymentStatus.SUCCEEDED,
          reason: IB_LATER_CASH_REASON,
        },
        select: { id: true },
      })
    : null;
  if (receipt) await reconcilePaymentAggregates({ paymentId: payment.id, store: tx });

  // #3535: cash arrived, so a clearing note still waiting to be sent is obsolete.
  await retirePendingClearingNote(tx, payment.bookingId);
  const task = await tx.manualRefundTask.create({
    data: {
      bookingId: payment.bookingId,
      paymentId: payment.id,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      occurrenceKey,
      amountCents: cents,
      raisedAmountCents: cents,
      reason: taskReason(payment.bookingId),
    },
    select: { id: true },
  });
  // #4516 (M4d): the owner is read plainly, with no Payment -> booking edge (INV-LOCK-002). A merge tries the owner's
  // credit key before it moves a booking. The settle either holds that key first, or waited for it and reads the owner
  // after the merge committed. An organisation's booking is never moved by a merge.
  if (journal) {
    await postHandBackObligation(tx, journal, { bookingId: payment.bookingId, taskId: task.id, amountCents: cents, origin: "XERO", debtorRead: "plain" });
  }
  logger.warn(
    { invoiceId: invoice.id, paymentId: payment.id, bookingId: payment.bookingId, invoiceCashCents: cash.knownCents, alreadyHandledCents, handBackCents: cents },
    "More Internet Banking cash arrived on a cancelled booking's invoice after an earlier transfer was credited or owed back; a hand-back task carries the difference (ALP-1117).",
  );
  return { cents, invoiceCashCents: cash.knownCents, alreadyHandledCents, receiptId: receipt?.id ?? null };
}

/** What an alert about a capped or partial credit says of cash still to come. */
export const LATER_CASH_OWED_SENTENCE = "If more cash arrives for this invoice later it will NOT credit automatically: a manual refund task is raised for it.";

/** What the officers are told when a later transfer raised a task, and the figure beside it. */
export function laterCashAlert(laterCash: LaterCash, format: ClubFormat): { amountCents: number; errorMessage: string } {
  return {
    amountCents: laterCash.cents,
    errorMessage: `The invoice of a cancelled booking holds ${formatCents(laterCash.cents, format)} of Internet Banking cash that has not been dealt with (the invoice's cash is now ${formatCents(laterCash.invoiceCashCents, format)}; ${formatCents(laterCash.alreadyHandledCents, format)} of it was dealt with before). Later cash is never credited automatically: a manual refund task has been raised on the payments board for the extra and stays open until somebody returns the money and closes it. Verify the invoice in Xero, then return it.`,
  };
}

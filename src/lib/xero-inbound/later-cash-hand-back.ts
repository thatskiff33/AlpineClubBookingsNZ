/**
 * A LATER bank transfer on the invoice of a cancelled booking (ALP-1117,
 * ALP-1131, ALP-1136, `INV-PAY-025`, `INV-PAY-184`, `INV-PAY-188`).
 *
 * An earlier payment was dealt with: credited or owed back because it came
 * after the cancel, or settled by the cancel under its policy because it came
 * before. The payment is settled from then on, so more cash on the same invoice
 * reaches no arm that credits or owes anything. This rule owes it: whoever owned
 * the booking, by one `ManualRefundTask`, never by account credit, because an
 * officer has to see what was already put right by hand.
 *
 * WHAT IS OWED. The invoice's cash, once Xero gives it in full, less what other
 * bookings on the invoice were credited, less what was already dealt with.
 * Never a figure capped at the payment's own amount: the first settle may have
 * written that amount down to the first transfer.
 *
 * WHAT WAS DEALT WITH. After a late-cash credit or task, what this cancellation
 * credited or handed back (`lateCashHandledCents`). With neither on record, the
 * money came before the cancel: its receipts, and never the policy's refund, so
 * what the club kept is never owed back. A replay of that invoice then holds no
 * more than its receipts, and owes nothing.
 *
 * A REFUND ONLY ITS XERO NOTE RECORDS is on no task, so it is counted beside them
 * (ALP-1245, `INV-PAY-192`, `note-only-refunds.ts`), or, where the receipts
 * answer, only what of it is above them: they hold its money already. Where it
 * leaves less than the transfer brought, or is not proved, the officers are told
 * of the rest (`laterCashBesideNoteRefunds`).
 *
 * ONLY WHERE PROVED. Receipts answer only when every one is this invoice's own
 * bank-transfer cash (`provenReceivedCents`, `invoiceProvesReceipts`). Otherwise
 * no figure can be proved: nothing is owed, and cash beyond what the receipts
 * hold is told to the officers once (`late-cash-notice.ts`).
 *
 * ONCE. A task is keyed on the payment and the invoice's cash total, looked up
 * in any status, so the same total raises one task ever; and what a task was
 * raised for counts as handed back, so a new total owes only what is new. An
 * officer's reason for closing one decides two exceptions, and the payments the
 * invoice lists decide when they apply (`late-cash-closed-tasks.ts`): money that
 * never arrived counts for nothing, after which a total can come round again as
 * other payments (`nextLaterCashOccurrenceKey`), and cash that rests on a task
 * raised in error is told once.
 *
 * THE RECEIPT. The transfer is recorded as a further PRIMARY receipt, so closing
 * the task finds cash to give back, and the journal funds the refund from it. A
 * receipt kept at the stored figure may hold some of that cash already, so only
 * what the receipts lack is written.
 */
import { BookingEventType, ManualRefundTaskKind, type ManualRefundTaskStatus, PaymentSource, PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { sumInternetBankingMintedCentsForBookings } from "@/lib/internet-banking-late-cash-credit";
import { retirePendingClearingNote } from "@/lib/invoice-clearing-note-evidence";
import { readNeverArrivedHistories } from "@/lib/late-cash-never-arrived-history";
import { isLateCashTask, isLaterTransfersTask } from "@/lib/late-cash-task-marks";
import logger from "@/lib/logger";
import { readRequestTookCents } from "@/lib/manual-refund-task-reopen-audit";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
import { type LateCashNoteRefundDoubt, type LateCashNoteRefundReason, type LateCashTaskCents, noteRefundDoubtSentence } from "@/lib/late-cash-after-cancel-note";
import type { IbLateCashUnprovedEventSnapshot } from "@/lib/manual-settlement-reversal-event";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { postHandBackObligation, type resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { reconcilePaymentAggregates } from "@/lib/payment-transactions";
import { PART_PAYMENT_RECOGNISED_REASON } from "@/lib/part-payment-recognition-reason";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { formatCents } from "@/lib/utils";
import { findBookingSupplementaryInvoiceIds } from "@/lib/xero-clearing-allocations";
import { paymentHasAnotherInvoice } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import {
  IB_LATE_CAPACITY_CANCEL_REASON,
  IB_LATER_CASH_REASON,
  isCapturedInternetBankingPrimary,
  isCashSizedBankReceipt,
  isInternetBankingPrimary,
  isStoredFigureBankReceipt,
  receiptCountsInvoiceCorrections,
} from "@/lib/xero-inbound/ib-receipt-reasons";
import {
  approvedAppeals,
  isClosedAsNeverArrived,
  isDismissed,
  LATE_CASH_TASK_SELECT,
  type LateCashTaskRow,
  nextLaterCashOccurrenceKey,
  mistakeStillListedCents,
  raisedCentsOf,
  receiptsAsPutBack,
  requestTookCentsOf,
  restingOnClosedTasks,
  restingStillToTell,
  toldPaymentGone,
} from "@/lib/xero-inbound/late-cash-closed-tasks";
import { lateCashNoticesOf, recordLateCashNoticeInTransaction } from "@/lib/xero-inbound/late-cash-notice";
import { readNoteOnlyRefunds } from "@/lib/xero-inbound/note-only-refunds";
import { asOlderServerLeft, countedByOlderServerCents } from "@/lib/xero-inbound/late-cash-older-server";
import type { AppliedCreditNote, InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

export type LaterCash = {
  /** What this delivery newly owes back, by the task it raised. */
  cents: number;
  invoiceCashCents: number;
  alreadyHandledCents: number;
  /** The receipt written for the transfer, or null when the receipts held its cash already. */
  receiptId: string | null;
  /** Cash left out of the task beside a refund only its Xero note records, which the officers' notice covers (`INV-PAY-192`). */
  leftOutCents?: number;
  /** Why some refund only its Xero note records is not proved, where one is not: the alert says so where nothing was left out for that reason. */
  doubt?: LateCashNoteRefundDoubt;
};

type ReceiptRow = { id: string; kind: PaymentTransactionKind; source: PaymentSource; status: PaymentStatus; reason: string | null; amountCents: number; createdAt: Date };

const sumCents = (cents: readonly number[]) => cents.reduce((sum, value) => sum + value, 0);

/**
 * What this cancellation already credited or handed back, or null when no
 * earlier transfer is on record as late. Pure, over rows the caller has read.
 *
 * A cancellation's own hand-back counts whatever its status: an officer who
 * dismissed it answered for that money, unless they said it never arrived: that
 * one stays on record at nothing (`INV-PAY-188`). No other task on the payment does: a card
 * payment captured late, say, is not this invoice's cash. An approved refund request pays a
 * dismissed hand-back's money after all, so of those two only the larger counts.
 * An officer's reopen may have lowered a task, with the rest already returned,
 * so when every receipt was sized from the invoice's cash the figure is never
 * less than those receipts, but for what an older server counted as dealt with
 * that nobody dealt with. (A receipt kept at the stored figure cannot say.)
 * A refund only its Xero note records (`noteOnlyCents`) is money given back like a task's, and those receipts hold it too.
 * An item an officer dismissed may have been dismissed because that refund had paid it. So where the two come to more than
 * the receipts hold, the part above them is taken for one money told twice and counted once (`toldTwiceCents`), and the
 * officers are told that nothing proves it.
 * A stated limit: a stored receipt that includes a price cut whose note reads as a refund (before #3536) seems to hold more
 * cash than came, so there the overlap reads too small, and that much of a later transfer is neither raised nor told.
 * Beside one of those, what a refund request took from a lowered task still
 * counts (ALP-1218), with the dismissed hand-backs, so that an approved request
 * is not counted beside its own cents. A part no request took is owed again.
 */
export function lateCashHandledCents(input: LateCashOnRecord): number | null {
  const { tasks, receipts } = input;
  const recorded = lateCashRecorded(input)?.cents ?? null;
  if (recorded === null) return null;
  return receipts.some(isStoredFigureBankReceipt) ? recorded : Math.max(recorded, receivedCents(receipts) - countedByOlderServerCents(tasks, receipts));
}

type LateCashOnRecord = { creditedCents: number; tasks: readonly LateCashTaskRow[]; receipts: readonly ReceiptRow[]; noteOnlyCents?: number; listedCorrectionCents?: number };

/** The same, by the credits, tasks and notes alone: what the receipts say was dealt with, and none of these shows, is left out. */
function lateCashRecorded(input: LateCashOnRecord): { cents: number; toldTwiceCents: number } | null {
  const { creditedCents, tasks, receipts, noteOnlyCents = 0, listedCorrectionCents = 0 } = input;
  const own = tasks.filter(isCancellationOwnHandBack);
  if (creditedCents === 0 && !own.some(isLateCashTask)) return null;
  const dismissed = own.filter((task) => isDismissed(task) && !isClosedAsNeverArrived(task));
  const appealedCents = raisedCentsOf(approvedAppeals(tasks));
  const dismissedCents = Math.max(raisedCentsOf(dismissed) + requestTookCentsOf(tasks), appealedCents);
  const cents = creditedCents + noteOnlyCents + raisedCentsOf(own.filter((task) => !isDismissed(task))) + dismissedCents;
  // Never more than the note's cents, nor than what was dismissed and paid by no request: those two always count.
  const toldTwiceCents = Math.min(noteOnlyCents, dismissedCents - appealedCents, Math.max(0, cents - receiptedCashCents(receipts, listedCorrectionCents)));
  return { cents: cents - toldTwiceCents, toldTwiceCents };
}

/** Whether another booking's payment is matched to this invoice too, so its cash may be that booking's. */
const sharesInvoice = (delivery: LateCashDelivery, paymentId: string) => delivery.invoicePaymentIds.some((id) => id !== paymentId);

const receivedCents = (receipts: readonly ReceiptRow[]) => sumCents(receipts.filter(isCapturedInternetBankingPrimary).map((row) => row.amountCents));

/**
 * What was paid before the cancel, by the payment's own receipts, or null when
 * they cannot prove it: none is captured, or one is not a bank transfer sized
 * from the invoice's cash (a stored figure, a card, an officer's cash).
 */
export function provenReceivedCents(receipts: readonly ReceiptRow[]): number | null {
  const captured = receipts.filter((row) => isCapturedTransactionStatus(row.status));
  return captured.length > 0 && captured.every(isCashSizedBankReceipt) ? receivedCents(captured) : null;
}

/** The cash the bank-transfer receipts hold. One kept at the stored figure still includes the invoice corrections, which are no cash. */
function receiptedCashCents(receipts: readonly ReceiptRow[], listedCorrectionCents: number): number {
  return Math.max(0, receivedCents(receipts) - (receiptCountsInvoiceCorrections(receipts) ? listedCorrectionCents : 0));
}

/** The part of this booking's cash no receipt holds yet. */
export function unreceiptedCents(input: { bookingCashCents: number; receipts: readonly ReceiptRow[]; listedCorrectionCents: number }): number {
  return Math.max(0, input.bookingCashCents - receiptedCashCents(input.receipts, input.listedCorrectionCents));
}

/**
 * What a later transfer raises beside the refunds only a Xero note records (`INV-PAY-192`), and what it leaves out for the
 * officers to check. Pure. `withoutNotesCents` and `withNotesCents` are the cash left once everything dealt with is taken
 * off, before and after the proved ones; `newCashCents` is the cash no receipt holds yet.
 *
 * All proved: what is left is owed, and where a refund took some of the new cash the officers hear how much. Not all
 * proved: the transfer's own cash at most, and the officers hear of the rest. Only one of the two can leave anything out.
 */
export function laterCashBesideNoteRefunds(input: { withoutNotesCents: number; withNotesCents: number; newCashCents: number; doubt: LateCashNoteRefundDoubt | null }): {
  raiseCents: number;
  leftOut: { reason: LateCashNoteRefundReason; cents: number } | null;
} {
  const { withoutNotesCents, withNotesCents, newCashCents, doubt } = input;
  const raiseCents = doubt === null ? withNotesCents : Math.min(withNotesCents, newCashCents);
  if (doubt !== null && withNotesCents > raiseCents) return { raiseCents, leftOut: { reason: doubt, cents: withNotesCents - raiseCents } };
  const takenCents = Math.min(withoutNotesCents, newCashCents) - Math.min(withNotesCents, newCashCents);
  return { raiseCents, leftOut: takenCents > 0 ? { reason: "above-cash", cents: takenCents } : null };
}

/**
 * What an earlier notice already asked about, or null when this one is told already. Once per payment, reason and cents.
 * Cash a proved refund took adds up until a receipt holds it, so there only the rise since the last notice is asked
 * about. A refund nobody can prove is one amount, asked about whole, and never from a lower total than one told of: that
 * reading is an older one, delivered late.
 */
function askedBefore(leftOut: { reason: LateCashNoteRefundReason; cents: number }, at: { receiptCents: number; invoiceCashCents: number }, notices: readonly IbLateCashUnprovedEventSnapshot[]): number | null {
  const told = notices.flatMap(({ noteRefund, receiptCents, invoiceCashCents }) => (noteRefund?.reason === leftOut.reason ? [{ cents: noteRefund.cents, receiptCents, invoiceCashCents }] : []));
  if (leftOut.reason !== "above-cash") return told.some((one) => one.cents === leftOut.cents || at.invoiceCashCents < one.invoiceCashCents) ? null : 0;
  const highest = Math.max(0, ...told.filter((one) => one.receiptCents === at.receiptCents).map((one) => one.cents));
  return leftOut.cents > highest ? highest : null;
}

/** Whether an earlier notice may have asked about some of this money: a refund nobody can prove is asked about whole each time. */
function mayOverlapEarlier(reason: LateCashNoteRefundReason, notices: readonly IbLateCashUnprovedEventSnapshot[]): boolean {
  return notices.some(({ noteRefund }) => noteRefund && (reason !== "above-cash" || noteRefund.reason !== "above-cash"));
}

/** The cancellation's own refund tasks by what became of them, for a notice; none for one whose money never arrived. */
function taskCentsOf(tasks: readonly LateCashTaskRow[]): LateCashTaskCents | null {
  const own = tasks.filter((task) => isCancellationOwnHandBack(task) && !isClosedAsNeverArrived(task));
  const centsOf = (status: ManualRefundTaskStatus) => raisedCentsOf(own.filter((task) => task.status === status));
  return own.length === 0 ? null : { openCents: centsOf("OPEN"), paidCents: centsOf("COMPLETED"), closedUnpaidCents: centsOf("DISMISSED") };
}

function taskReason(bookingId: string, leftOut: boolean): string {
  const what = leftOut ? "this task is for part of it, and an email to finance covers the rest" : "this task is for the difference";
  return `Booking ${storedShortBookingId(bookingId)} was cancelled, and an earlier payment for it was already dealt with. Its Xero invoice now shows more money than was dealt with: ${what}. Return it by hand. Check the invoice in Xero and the bank statement first. If the extra was already sent back, close this task as "${HAND_BACK_DISMISS_REASON_COPY["paid-another-way"].label}"; if it was already added as account credit by hand, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}"; if it never arrived, as "${HAND_BACK_DISMISS_REASON_COPY["never-arrived"].label}".`.slice(
    0,
    MANUAL_REFUND_TASK_REASON_MAX,
  );
}

/** The settle's own facts about the delivery, for a payment with no late cash on record. */
export type LateCashDelivery = {
  /** Every bank-transfer payment matched to this invoice, this one included. */
  invoicePaymentIds: readonly string[];
  /** The receipts this delivery captured: they are its own cash, not what was held before it. */
  newReceiptIds: readonly string[];
  /** The invoice the payment was stamped with before this delivery. */
  stampedInvoiceId: string | null;
};

type HeldBefore = { provedCents: number } | { provedCents: null; receiptedCents: number; spokenForCents: number };

/** Whether the payment is, or was once, on another invoice too: by the stamp it had before this delivery, or by a link, active or retired. */
async function onAnotherInvoice(tx: Prisma.TransactionClient, input: { payment: { id: string }; invoiceId: string; delivery: LateCashDelivery }): Promise<boolean> {
  const { stampedInvoiceId } = input.delivery;
  return (stampedInvoiceId !== null && stampedInvoiceId !== input.invoiceId) || paymentHasAnotherInvoice(input.payment.id, input.invoiceId, tx);
}

/**
 * Whether the payment's receipts can only hold THIS invoice's cash: it is on no
 * other invoice and never was, no other payment shares this one, and a part
 * payment the cancel recognised (one row for all the booking's invoices) had only
 * this one to read.
 * Nor may the settle itself have cancelled the booking for want of beds: its
 * credit or task would be on record, so an organisation's transfer that has
 * neither (v0.15.0 and older, ALP-1111) was received and never dealt with.
 * That event is written after the settle commits, so one a crash lost is missed:
 * a stated limit, and only such an old booking can be without a task here.
 */
async function invoiceProvesReceipts(
  tx: Prisma.TransactionClient,
  input: { payment: { id: string; bookingId: string }; invoiceId: string; delivery: LateCashDelivery; receipts: readonly ReceiptRow[] },
): Promise<boolean> {
  const { payment, delivery, receipts } = input;
  if (sharesInvoice(delivery, payment.id) || delivery.newReceiptIds.length > 0) return false;
  if (await onAnotherInvoice(tx, input)) return false;
  const cancelsForBeds = await tx.bookingEvent.count({
    where: { bookingId: payment.bookingId, type: BookingEventType.CANCELLED, reason: IB_LATE_CAPACITY_CANCEL_REASON },
  });
  if (cancelsForBeds > 0) return false;
  if (!receipts.some((row) => row.reason === PART_PAYMENT_RECOGNISED_REASON)) return true;
  return (await findBookingSupplementaryInvoiceIds(payment.bookingId, tx)).length === 0;
}

/** What the invoice held before this delivery, for a payment with no late cash on record: proved, or only what the receipts say. */
async function heldBeforeDelivery(
  tx: Prisma.TransactionClient,
  input: {
    payment: { id: string; bookingId: string };
    invoiceId: string;
    delivery: LateCashDelivery;
    receipts: readonly ReceiptRow[];
    listedCorrectionCents: number;
    /** An officer was told of this payment once: what they then did is not on its receipts. */
    noticed: boolean;
  },
): Promise<HeldBefore> {
  const { payment, delivery } = input;
  const provedCents = provenReceivedCents(input.receipts);
  if (provedCents !== null && !input.noticed && (await invoiceProvesReceipts(tx, input))) return { provedCents };
  const sharedIds = delivery.invoicePaymentIds.filter((id) => id !== payment.id);
  const shared = sharedIds.length === 0
    ? []
    : await tx.paymentTransaction.findMany({ where: { paymentId: { in: sharedIds } }, select: RECEIPT_SELECT, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
  const rows = [...input.receipts, ...shared].filter((row) => !delivery.newReceiptIds.includes(row.id));
  // Another booking's transfer still to be recorded is in this cash too, and its own turn deals with it.
  const waiting = shared.filter((row) => isInternetBankingPrimary(row) && row.status === PaymentStatus.PENDING);
  const receiptedCents = receiptedCashCents(rows, input.listedCorrectionCents);
  return { provedCents: null, receiptedCents, spokenForCents: receiptedCents + sumCents(waiting.map((row) => row.amountCents)) };
}

const RECEIPT_SELECT = { id: true, kind: true, source: true, status: true, reason: true, amountCents: true, createdAt: true } as const;

/**
 * The payment's tasks, each with what refund requests took from it (`LateCashTaskRow.requestTookCents`). Its put-backs'
 * audit entries are read only where the payment has a refund request's task: without one, none can have taken anything.
 */
async function readLateCashTasks(tx: Prisma.TransactionClient, payment: { id: string; bookingId: string }): Promise<LateCashTaskRow[]> {
  const rows = await tx.manualRefundTask.findMany({ where: { bookingId: payment.bookingId, paymentId: payment.id }, select: LATE_CASH_TASK_SELECT });
  if (!rows.some(isRefundRequestHandBackTask)) return rows;
  const took = await readRequestTookCents(tx, rows.filter(isCancellationOwnHandBack).map((row) => row.id));
  return rows.map((row) => ({ ...row, requestTookCents: took.get(row.id) }));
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
    delivery: LateCashDelivery;
  },
): Promise<LaterCash | null> {
  const { payment, journal, invoice, cash, delivery } = input;
  if (!cash.complete) return null;
  const taskRows = await readLateCashTasks(tx, payment);
  // ALP-1136: a never-arrived task an older server put back is read for what that server then left.
  const { tasks, putBackCents } = asOlderServerLeft(taskRows, await readNeverArrivedHistories(tx, taskRows.filter((task) => task.neverArrivedReceiptCents !== null)));
  const listedCorrectionCents = sumCents(input.listedCorrections.map((note) => note.appliedCents));
  const receiptRows = await tx.paymentTransaction.findMany({
    where: { paymentId: payment.id },
    select: RECEIPT_SELECT,
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const bookingCashCents = cash.knownCents - input.otherBookingsCents - mistakeStillListedCents({ tasks, receipts: receiptRows, cash, listedCorrectionCents });
  const receipts = receiptsAsPutBack(receiptRows, putBackCents);
  const creditedCents = await sumInternetBankingMintedCentsForBookings(tx, [payment.bookingId]);
  // ALP-1245: what is dealt with before, and after, the refunds only a Xero note records.
  let withoutNotesCents = lateCashHandledCents({ creditedCents, tasks, receipts });
  let alreadyHandledCents: number;
  let doubt: LateCashNoteRefundDoubt | null = null;
  // Where a refund is not proved, a late first transfer's receipt does not prove it either, so the officers hear of all that
  // nothing on record gave back. A receipt from before the cancel does: it holds what the club kept, too.
  let onRecordCents: number | null = null;
  if (withoutNotesCents === null) {
    // A notice about a closed task, or about a refund only its note records, says nothing of what the receipts prove.
    const noticed = (await lateCashNoticesOf(tx, payment)).filter((notice) => !notice.closedTask && !notice.noteRefund);
    const held = await heldBeforeDelivery(tx, { payment, invoiceId: invoice.id, delivery, receipts, listedCorrectionCents, noticed: noticed.length > 0 });
    if (held.provedCents === null) {
      // Only a total above every one already told of for this invoice: a lower reading is an older one, delivered late.
      const told = noticed.filter((notice) => notice.invoiceId === invoice.id).map((notice) => notice.invoiceCashCents);
      if (cash.knownCents > Math.max(held.spokenForCents, ...told)) {
        const noteOnly = await readNoteOnlyRefunds(tx, payment.id);
        await recordLateCashNoticeInTransaction(tx, {
          payment,
          invoice,
          invoiceCashCents: cash.knownCents,
          receiptCents: held.receiptedCents,
          toldOfCents: told.length > 0 ? Math.max(...told) : null,
          // Left out of the figure above, but the payment shows them: the notice says why.
          justRecordedCents: receivedCents(receipts.filter((row) => delivery.newReceiptIds.includes(row.id))),
          otherInvoice: await onAnotherInvoice(tx, { payment, invoiceId: invoice.id, delivery }),
          sharedInvoice: sharesInvoice(delivery, payment.id),
          closedTask: null,
          // ALP-1245: told, so nobody returns by hand what a refund the app does know of gave back.
          refundedByNoteCents: noteOnly.cents,
          noteRefundDoubt: noteOnly.doubt,
        });
      }
      return null;
    }
    withoutNotesCents = held.provedCents;
    // The receipts hold the refunded money already, so only a refund above them all takes from this transfer.
    // One not proved changes no figure here, since more than the transfer's own cash is never left: the alert names it, because
    // the money may have been held for a refund that was never sent.
    const noteOnly = await readNoteOnlyRefunds(tx, payment.id);
    alreadyHandledCents = Math.max(withoutNotesCents, noteOnly.cents);
    doubt = noteOnly.doubt;
  } else {
    const noteOnly = await readNoteOnlyRefunds(tx, payment.id);
    const onRecord = { creditedCents, tasks, receipts, noteOnlyCents: noteOnly.cents, listedCorrectionCents };
    const recorded = lateCashRecorded(onRecord);
    alreadyHandledCents = lateCashHandledCents(onRecord) ?? withoutNotesCents;
    doubt = noteOnly.doubt ?? (recorded && recorded.toldTwiceCents > 0 ? "closed-task" : null);
    const firstWasLate = creditedCents > 0 || tasks.some((task) => isLateCashTask(task) && !isLaterTransfersTask(task));
    if (doubt !== null && firstWasLate) onRecordCents = recorded?.cents ?? null;
  }
  const newCashCents = unreceiptedCents({ bookingCashCents, receipts, listedCorrectionCents });
  const { raiseCents, leftOut } = laterCashBesideNoteRefunds({
    withoutNotesCents: Math.max(0, bookingCashCents - withoutNotesCents),
    withNotesCents: Math.max(0, bookingCashCents - (onRecordCents ?? alreadyHandledCents)),
    newCashCents,
    doubt,
  });
  const occurrenceKey = nextLaterCashOccurrenceKey(tasks, payment.id, cash);
  const cents = tasks.some((task) => task.occurrenceKey === occurrenceKey) ? 0 : raiseCents;
  if (leftOut) {
    const receiptedCents = receiptedCashCents(receipts, listedCorrectionCents);
    const notices = await lateCashNoticesOf(tx, payment);
    const taskCents = taskCentsOf(tasks);
    const askedCents = askedBefore(leftOut, { receiptCents: receiptedCents, invoiceCashCents: cash.knownCents }, notices);
    if (askedCents !== null) {
      await recordLateCashNoticeInTransaction(tx, {
        payment,
        invoice,
        invoiceCashCents: cash.knownCents,
        receiptCents: receiptedCents,
        toldOfCents: null,
        justRecordedCents: 0,
        otherInvoice: false,
        sharedInvoice: sharesInvoice(delivery, payment.id),
        closedTask: null,
        noteRefundDoubt: leftOut.reason === doubt ? null : doubt,
        noteRefund: { ...leftOut, askedCents, raisedCents: cents, ...(mayOverlapEarlier(leftOut.reason, notices) ? { mayOverlapEarlier: true } : {}), ...(taskCents ? { tasks: taskCents } : {}) },
      });
    }
  }
  const resting = restingOnClosedTasks({ tasks, cash, cashCents: bookingCashCents, handledCents: alreadyHandledCents });
  if (resting) {
    const told = (await lateCashNoticesOf(tx, payment)).flatMap(({ invoiceId, invoiceCashCents, closedTask }) => (closedTask && invoiceId === invoice.id ? [{ ...closedTask, invoiceCashCents }] : []));
    if (restingStillToTell(resting, cash.knownCents, told)) {
      await recordLateCashNoticeInTransaction(tx, {
        payment,
        invoice,
        invoiceCashCents: cash.knownCents,
        receiptCents: receiptedCashCents(receipts, listedCorrectionCents),
        toldOfCents: told.length > 0 ? Math.max(...told.map((notice) => notice.invoiceCashCents)) : null,
        justRecordedCents: 0,
        otherInvoice: false,
        sharedInvoice: sharesInvoice(delivery, payment.id),
        closedTask: { ...resting, raisedCents: cents, toldPaymentGone: toldPaymentGone(resting, told) },
      });
    }
  }
  if (cents === 0) return null;

  const receipt = newCashCents > 0
    ? await tx.paymentTransaction.create({
        data: {
          paymentId: payment.id,
          kind: PaymentTransactionKind.PRIMARY,
          source: PaymentSource.INTERNET_BANKING,
          xeroInvoiceId: invoice.id,
          xeroInvoiceNumber: invoice.number,
          reference: payment.reference ?? undefined,
          amountCents: newCashCents,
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
      reason: taskReason(payment.bookingId, leftOut !== null),
      lateCashXeroPaymentIds: [...(cash.listedIds ?? [])],
      lateCashReceiptId: receipt?.id ?? null,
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
    "More Internet Banking cash arrived on a cancelled booking's invoice after an earlier payment was dealt with; a hand-back task carries the difference (ALP-1117, ALP-1131).",
  );
  return { cents, invoiceCashCents: cash.knownCents, alreadyHandledCents: onRecordCents ?? alreadyHandledCents, receiptId: receipt?.id ?? null, ...(doubt && leftOut?.reason !== doubt ? { doubt } : {}), ...(leftOut ? { leftOutCents: leftOut.cents } : {}) };
}

/** What an alert about a capped or partial credit says of cash still to come. */
export const LATER_CASH_OWED_SENTENCE = "If more cash arrives for this invoice later it will NOT credit automatically: a manual refund task is raised for it.";

/** What the officers are told when a later transfer raised a task, and the figure beside it. */
export function laterCashAlert(laterCash: LaterCash, format: ClubFormat): { amountCents: number; errorMessage: string } {
  const handled = formatCents(laterCash.alreadyHandledCents, format);
  const before = laterCash.doubt ? `the app counts ${handled} of it as dealt with before, but can't prove all of that` : `${handled} of it was dealt with before`;
  return {
    amountCents: laterCash.cents,
    errorMessage: `The invoice of a cancelled booking holds ${formatCents(laterCash.cents, format)} of Internet Banking cash that has not been dealt with (the invoice's cash is now ${formatCents(laterCash.invoiceCashCents, format)}; ${before}). Later cash is never credited automatically: a manual refund task has been raised on the payments board for the extra and stays open until somebody returns the money and closes it. Verify the invoice in Xero, then return it.${laterCash.leftOutCents ? ` ${formatCents(laterCash.leftOutCents, format)} of the money on the invoice is not in that task, because a refund recorded only by its Xero credit note may already have given it back: the email "Money on a cancelled booking's invoice" says what to check.` : ""}${noteRefundDoubtSentence(laterCash.doubt ?? null)}`,
  };
}

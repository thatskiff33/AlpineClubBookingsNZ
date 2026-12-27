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
import { BookingEventType, ManualRefundTaskKind, PaymentSource, PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { sumInternetBankingMintedCentsForBookings } from "@/lib/internet-banking-late-cash-credit";
import { retirePendingClearingNote } from "@/lib/invoice-clearing-note-evidence";
import { readNeverArrivedHistories } from "@/lib/late-cash-never-arrived-history";
import { isLateCashTask } from "@/lib/late-cash-task-marks";
import logger from "@/lib/logger";
import { readRequestTook } from "@/lib/manual-refund-task-reopen-audit";
import { isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { isCancellationOwnHandBack } from "@/lib/manual-refund-task-hand-back-population";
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
import { asOlderServerLeft, countedByOlderServerCents } from "@/lib/xero-inbound/late-cash-older-server";
import type { AppliedCreditNote, InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

export type LaterCash = {
  /** What this delivery newly owes back, by the task it raised. */
  cents: number;
  invoiceCashCents: number;
  alreadyHandledCents: number;
  /** The receipt written for the transfer, or null when the receipts held its cash already. */
  receiptId: string | null;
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
 * Beside one of those, what a refund request took from a lowered task still
 * counts (ALP-1218), with the dismissed hand-backs, so that an approved request
 * is not counted beside its own cents. A part no request took is owed again.
 */
export function lateCashHandledCents(input: { creditedCents: number; tasks: readonly LateCashTaskRow[]; receipts: readonly ReceiptRow[] }): number | null {
  const { creditedCents, tasks, receipts } = input;
  const own = tasks.filter(isCancellationOwnHandBack);
  if (creditedCents === 0 && !own.some(isLateCashTask)) return null;
  const dismissed = own.filter((task) => isDismissed(task) && !isClosedAsNeverArrived(task));
  const recorded = creditedCents + raisedCentsOf(own.filter((task) => !isDismissed(task))) + Math.max(raisedCentsOf(dismissed) + requestTookCentsOf(tasks), raisedCentsOf(approvedAppeals(tasks)));
  return receipts.some(isStoredFigureBankReceipt) ? recorded : Math.max(recorded, receivedCents(receipts) - countedByOlderServerCents(tasks, receipts));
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

function taskReason(bookingId: string): string {
  return `Booking ${storedShortBookingId(bookingId)} was cancelled, and an earlier payment for it was already dealt with. Its Xero invoice now shows more money than was dealt with: this task is for the difference. Return it by hand. Check the invoice in Xero and the bank statement first. If the extra was already sent back, close this task as "${HAND_BACK_DISMISS_REASON_COPY["paid-another-way"].label}"; if it was already added as account credit by hand, as "${HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label}"; if it never arrived, as "${HAND_BACK_DISMISS_REASON_COPY["never-arrived"].label}".`.slice(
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
 * The payment's tasks, oldest first, each with what refund requests took from it (`LateCashTaskRow.requestTook`). Its put-backs'
 * audit entries are read only where the payment has a refund request's task: without one, none can have taken anything.
 */
async function readLateCashTasks(tx: Prisma.TransactionClient, payment: { id: string; bookingId: string }): Promise<LateCashTaskRow[]> {
  const rows = await tx.manualRefundTask.findMany({ where: { bookingId: payment.bookingId, paymentId: payment.id }, select: LATE_CASH_TASK_SELECT, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  if (!rows.some(isRefundRequestHandBackTask)) return rows;
  const took = await readRequestTook(tx, rows.filter(isCancellationOwnHandBack).map((row) => row.id));
  return rows.map((row) => ({ ...row, requestTook: took.filter(({ taskId }) => taskId === row.id) }));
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
  let alreadyHandledCents = lateCashHandledCents({ creditedCents, tasks, receipts });
  if (alreadyHandledCents === null) {
    const noticed = (await lateCashNoticesOf(tx, payment)).filter((notice) => !notice.closedTask);
    const held = await heldBeforeDelivery(tx, { payment, invoiceId: invoice.id, delivery, receipts, listedCorrectionCents, noticed: noticed.length > 0 });
    if (held.provedCents === null) {
      // Only a total above every one already told of for this invoice: a lower reading is an older one, delivered late.
      const told = noticed.filter((notice) => notice.invoiceId === invoice.id).map((notice) => notice.invoiceCashCents);
      if (cash.knownCents > Math.max(held.spokenForCents, ...told)) {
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
        });
      }
      return null;
    }
    alreadyHandledCents = held.provedCents;
  }
  const occurrenceKey = nextLaterCashOccurrenceKey(tasks, payment.id, cash);
  const cents = tasks.some((task) => task.occurrenceKey === occurrenceKey) ? 0 : Math.max(0, bookingCashCents - alreadyHandledCents);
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

  const receiptCents = unreceiptedCents({ bookingCashCents, receipts, listedCorrectionCents });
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

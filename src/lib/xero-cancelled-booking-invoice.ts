/**
 * ALP-1294: THE XERO INVOICE OF A BOOKING THAT WAS CANCELLED BEFORE IT HAD ONE.
 *
 * A create that failed, or was still running, when its booking was cancelled:
 * the cancel read no invoice, so it cleared none.
 *
 *  - THE CANCEL SETTLED NO CAPTURED MONEY: nothing is owed, a change fee
 *    included (`INV-PAY-018`), so no invoice is raised
 *    ({@link cancelledBookingOwesNoInvoice}). A late capture kept after such a
 *    cancel is on an invoice of its own (`INV-PAY-110`).
 *  - IT DECIDED WHAT TO DO WITH CAPTURED MONEY: the invoice is raised, and never
 *    emailed. It records the club's income, and each refund's credit note needs
 *    it. The card payment on it is what the club still holds plus each refund a
 *    note of its own takes back out ({@link cardMoneyForCancelledBooking}): 200
 *    dollars paid and 150 refunded is a 200 dollar invoice paid by 200 dollars,
 *    and a 150 dollar note, which leaves the 50 the club kept.
 *
 * The invoice's notes waited for it, so they are queued once it is linked
 * ({@link queueNotesOfCancelledBooking}).
 */
import { BookingStatus, type Prisma } from "@prisma/client";

import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { loadCancellationRefundDecisionEvidence } from "@/lib/cancellation-refund-decision-evidence";
import { cancellationCreditsOf, getCancellationCreditCents, isCancellationRefundDecisionRecorded } from "@/lib/cancellation-settled-money";
import logger from "@/lib/logger";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { findLateCaptureIntentsOnPayment } from "@/lib/refund-note-eligible-cash";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { CANCELLED_BOOKING_NO_INVOICE_REFUSAL, cancelledBookingNoInvoiceReason } from "@/lib/xero-cancelled-booking-invoice-copy";
import { XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isResolvedInXero } from "@/lib/xero-operation-resolution";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { isRefundNoteGapPayment } from "@/lib/xero-refund-note-gap-standing";
import { isRefundCreditNoteLinkCancelledInXero } from "@/lib/xero-refund-note-status";
import { completeXeroSyncOperation } from "@/lib/xero-sync";
import { isClosedCopyOfHeldDocument } from "@/lib/xero-unanswered-write";

interface CancellableBooking {
  id: string;
  status: string;
  organiserSettled: boolean;
  payment: { status: string } | null;
}

/**
 * Whether the booking is cancelled and owes no invoice. Not asked of the
 * payment's status alone: money captured after an unpaid cancel is not this
 * invoice's. A group organiser's cancel records no decision on a joiner's
 * booking, and nothing captures the organiser's payment for one already
 * cancelled, so there a captured payment is money the cancel settled.
 */
export async function cancelledBookingOwesNoInvoice(booking: CancellableBooking): Promise<boolean> {
  if (booking.status !== BookingStatus.CANCELLED) return false;
  if (booking.organiserSettled && booking.payment && isCapturedPaymentStatus(booking.payment.status)) return false;
  return !isCancellationRefundDecisionRecorded(await loadCancellationRefundDecisionEvidence(booking.id));
}

/** Closes the create, saying why it raised nothing. Loud, as every other create that is abandoned is (#1765). */
export async function closeInvoiceOfCancelledBooking(bookingId: string, claim: XeroOperationClaim | null | undefined): Promise<void> {
  const reason = cancelledBookingNoInvoiceReason(bookingId);
  logger.warn({ bookingId, syncOperationId: claim?.id ?? null }, reason);
  if (claim) await completeXeroSyncOperation(claim, { status: "CANCELLED", responsePayload: { skipped: true, refusal: CANCELLED_BOOKING_NO_INVOICE_REFUSAL, reason } });
}

type AccountCreditNote = { cents: number; state: "none" | "missing" | "standing" | "withdrawn"; memberCreditId?: string };

/**
 * The credit this booking's cancellation put on the member's account, and
 * whether its credit note is, or will be, in Xero: `standing` in Xero, on its
 * way, failed with its own Retry, or made by hand; `withdrawn` where it was
 * voided in Xero or cancelled here, which the app never raises again; `missing`
 * where the cancel's queueing of it was lost.
 */
async function readAccountCreditNote(payment: { id: string; bookingId: string }): Promise<AccountCreditNote> {
  const credits = await prisma.memberCredit.findMany({
    where: { sourceBookingId: payment.bookingId },
    select: { id: true, type: true, description: true, amountCents: true },
  });
  const cents = getCancellationCreditCents(payment.bookingId, credits);
  if (cents <= 0) return { cents: 0, state: "none" };
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: payment.id, xeroObjectType: "CREDIT_NOTE", role: ACCOUNT_CREDIT_NOTE_ROLE },
    select: { active: true, metadata: true },
  });
  if (links.some((link) => link.active && !isRefundCreditNoteLinkCancelledInXero(link.metadata))) return { cents, state: "standing" };
  if (links.length > 0) return { cents, state: "withdrawn" };
  const rows = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: payment.id, entityType: "CREDIT_NOTE", operationType: "CREATE", queueType: XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE },
    select: { status: true, manuallyResolvedAt: true, responsePayload: true },
  });
  if (rows.some((row) => row.status !== "CANCELLED" || isResolvedInXero(row) || isClosedCopyOfHeldDocument(row))) return { cents, state: "standing" };
  if (rows.length > 0) return { cents, state: "withdrawn" };
  const lots = cancellationCreditsOf(payment.bookingId, credits);
  return { cents, state: "missing", ...(lots.length === 1 ? { memberCreditId: lots[0]!.id } : {}) };
}

type CardPayment = { id: string; bookingId: string; amountCents: number; refundedAmountCents: number };

/**
 * The refunded cents a credit note of their own takes out of Xero, or will. A
 * refund no note will answer stays off the invoice's payment instead: one held
 * for an officer, one they said needs none, or one of money the invoice never
 * received.
 */
async function refundsCarriedByOwnNote(payment: CardPayment): Promise<number> {
  if (payment.refundedAmountCents <= 0) return 0;
  const gap = await readRefundCreditNoteGap(payment);
  const credit = await readAccountCreditNote(payment);
  const cents = gap.cashRefundCents - gap.awaitingOfficerCents - gap.noneNeededCents + (credit.state === "withdrawn" ? 0 : credit.cents);
  return Math.min(payment.refundedAmountCents, Math.max(0, cents));
}

/** A card capture the invoice's payment may hold, as the create's snapshot read it. */
export type CaptureAtBuild = { paymentIntentId: string; netCents: number; refundedCents: number };

/**
 * The card money a cancelled booking's invoice records: what the club holds,
 * plus the refunds their own notes take back out. A late capture's money is on
 * a receipt of its own (`INV-PAY-110`), so it is left out. `capturesAtBuild` is
 * the same money by capture, oldest first: what the link records of each says
 * whether a later refund of it gets a note (`captures-xero-never-received.ts`).
 */
export async function cardMoneyForCancelledBooking(
  payment: CardPayment,
  captures: readonly CaptureAtBuild[],
): Promise<{ netCapturedCents: number; capturesAtBuild: CaptureAtBuild[] }> {
  const late = await findLateCaptureIntentsOnPayment(payment.id, captures.map((capture) => capture.paymentIntentId));
  const lateCents = captures.reduce((sum, capture) => sum + (late.has(capture.paymentIntentId) ? capture.netCents : 0), 0);
  const carriedCents = await refundsCarriedByOwnNote(payment);
  let left = carriedCents;
  const capturesAtBuild = captures.filter((capture) => !late.has(capture.paymentIntentId)).map((capture) => {
    const carried = Math.min(left, capture.refundedCents);
    left -= carried;
    return { ...capture, netCents: capture.netCents + carried, refundedCents: capture.refundedCents - carried };
  });
  return { netCapturedCents: Math.max(0, payment.amountCents - payment.refundedAmountCents - lateCents + carriedCents), capturesAtBuild };
}

/**
 * The card money captured since the create read the booking, in the link's
 * transaction: a change paid for while Xero made the invoice, on a booking then
 * cancelled. The invoice does not hold it, and nothing raises a receipt for it
 * on a cancelled booking. A late capture has its own.
 */
export async function cardMoneyCapturedSince(paymentId: string, atBuild: readonly CaptureAtBuild[], tx: Prisma.TransactionClient): Promise<number> {
  const known = atBuild.map((capture) => capture.paymentIntentId);
  const since = await tx.paymentTransaction.findMany({
    where: { paymentId, source: "STRIPE", status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] }, stripePaymentIntentId: { not: null, notIn: known } },
    select: { stripePaymentIntentId: true, amountCents: true },
  });
  if (since.length === 0) return 0;
  const late = await findLateCaptureIntentsOnPayment(paymentId, since.flatMap((row) => row.stripePaymentIntentId ?? []), tx);
  return since.reduce((sum, row) => sum + (late.has(row.stripePaymentIntentId!) ? 0 : row.amountCents), 0);
}

/**
 * Once the invoice is linked: queues each credit note of the cancellation that
 * is missing. A card refund's failed for want of the invoice; the member's
 * credit's may never have been queued. Both enqueues skip a note already there,
 * so a run that comes back here raises no second. One that is refused is the
 * treasurer's task. Throws where a note could not be queued: the row then fails,
 * and its Retry comes back here. The outbox runs the create that calls this, so
 * its enqueues are loaded here and not with the module (`INV-SSOT-008`).
 */
export async function queueNotesOfCancelledBooking(input: { bookingId: string; paymentId: string; xeroInvoiceId: string; createdByMemberId?: string }): Promise<void> {
  const { bookingId, paymentId, xeroInvoiceId, createdByMemberId } = input;
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, bookingId: true, source: true, refundedAmountCents: true, xeroInvoiceId: true } });
  let refusedCents = 0;
  if (isRefundNoteGapPayment(payment)) {
    const gap = await readRefundCreditNoteGap(payment);
    if (gap.uncoveredCents > 0) {
      const { queueMissingRefundNotes } = await import("@/lib/missing-refund-notes");
      ({ refusedCents } = await queueMissingRefundNotes({ paymentId, bookingId, refundedAmountCents: payment.refundedAmountCents, ...gap }, { createdByMemberId }));
    }
  }
  const credit = await readAccountCreditNote(payment);
  if (credit.state === "missing") {
    const { enqueueXeroAccountCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
    await enqueueXeroAccountCreditNoteOperation(paymentId, credit.cents, { createdByMemberId, memberCreditId: credit.memberCreditId });
  }
  if (refusedCents > 0) {
    await raisePrimaryInvoiceReviewTask({ kind: "REFUND_NOTE_REFUSED", bookingId, xeroInvoiceId, gapCents: refusedCents, figures: { refusedRefundNoteCents: refusedCents, bookingCancelled: true }, createdByMemberId });
  }
}

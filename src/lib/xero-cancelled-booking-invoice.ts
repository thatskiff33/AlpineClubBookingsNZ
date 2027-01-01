/**
 * ALP-1294: THE XERO INVOICE OF A BOOKING THAT WAS CANCELLED BEFORE IT HAD ONE.
 *
 * A create that failed, or was still running, when its booking was cancelled:
 * the cancel read no invoice, so it cleared none.
 *
 *  - THE CANCEL SETTLED NO CAPTURED MONEY: nothing is owed, a change fee
 *    included (`INV-PAY-018`), so no invoice is raised
 *    ({@link whyCancelledBookingOwesNoInvoice}). A late capture kept after such a
 *    cancel is on an invoice of its own (`INV-PAY-110`).
 *  - ACCOUNT CREDIT WAS ALL THAT PAID FOR IT: none where the member has all of it
 *    back. Where the club kept some, the invoice is raised for that, and the
 *    treasurer allocates it (`xero-cancelled-booking-credit.ts`).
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

import { XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { isCapturedPaymentStatus } from "@/lib/booking-payment-state";
import { loadCancellationRefundDecisionEvidence } from "@/lib/cancellation-refund-decision-evidence";
import { cancellationCreditsOf, getCancellationCreditCents, isCancellationRefundDecisionRecorded } from "@/lib/cancellation-settled-money";
import logger from "@/lib/logger";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { findLateCaptureIntentsOnPayment } from "@/lib/refund-note-eligible-cash";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { cancelGaveBackAllThatPaid } from "@/lib/xero-cancelled-booking-credit";
import { assertCancelledBookingInvoiceNotInXero } from "@/lib/xero-cancelled-invoice-in-doubt";
import { cancelledBookingNoInvoiceReason, type CancelledBookingNoInvoiceRefusal } from "@/lib/xero-cancelled-booking-invoice-copy";
import { readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";
import { XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isResolvedInXero } from "@/lib/xero-operation-resolution";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import { readRefundCreditNoteGap, readRefundCreditNoteGapWithEvidence } from "@/lib/xero-refund-credit-note-gap";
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
 * Why the booking is cancelled and owes no invoice, or null. Not asked of the
 * payment's status alone: money captured after an unpaid cancel is not this
 * invoice's. A group organiser's cancel records no decision on a joiner's
 * booking, and nothing captures the organiser's payment for one already
 * cancelled, so there a captured payment is money the cancel settled.
 */
export async function whyCancelledBookingOwesNoInvoice(booking: CancellableBooking): Promise<CancelledBookingNoInvoiceRefusal | null> {
  if (booking.status !== BookingStatus.CANCELLED) return null;
  if (booking.organiserSettled && booking.payment && isCapturedPaymentStatus(booking.payment.status)) return null;
  if (!isCancellationRefundDecisionRecorded(await loadCancellationRefundDecisionEvidence(booking.id))) return "cancelled-booking-owes-no-invoice";
  return (await cancelGaveBackAllThatPaid(booking.id)) ? "cancelled-booking-credit-given-back" : null;
}

/** Closes the create, saying why it raised nothing. Loud, as every other create that is abandoned is (#1765). Never one whose earlier send may be in Xero: that throws, and the row stays held (ALP-1270). */
export async function closeInvoiceOfCancelledBooking(bookingId: string, refusal: CancelledBookingNoInvoiceRefusal, claim: XeroOperationClaim | null | undefined): Promise<void> {
  await assertCancelledBookingInvoiceNotInXero(bookingId, claim);
  const reason = cancelledBookingNoInvoiceReason(bookingId, refusal);
  logger.warn({ bookingId, syncOperationId: claim?.id ?? null }, reason);
  if (claim) await completeXeroSyncOperation(claim, { status: "CANCELLED", responsePayload: { skipped: true, refusal, reason } });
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
 *
 * Read from the card's own refund records, through the one gap reader, and never
 * from what the notes say: a refund whose note is still to come counts too.
 * `readNoteOnlyRefunds` (`INV-PAY-192`) answers the other question, what a bank
 * transfer gave back that ONLY a note records, and proves no cents beside a card
 * refund. So the two never add the same refund.
 */
async function refundsCarriedByOwnNote(payment: CardPayment) {
  if (payment.refundedAmountCents <= 0) return { carriedCents: 0, neverReceived: new Set<string>() };
  const { gap, eligible } = await readRefundCreditNoteGapWithEvidence(payment);
  const credit = await readAccountCreditNote(payment);
  const cash = Math.max(0, gap.cashRefundCents - eligible.lateCaptureEligibleCents - gap.awaitingOfficerCents - gap.noneNeededCents);
  const cents = cash + (credit.state === "withdrawn" ? 0 : credit.cents);
  return { carriedCents: Math.min(payment.refundedAmountCents, cents), neverReceived: new Set(eligible.neverReceivedPaymentIntentIds) };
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
  const { carriedCents, neverReceived } = await refundsCarriedByOwnNote(payment);
  let left = carriedCents;
  const capturesAtBuild = captures.filter((capture) => !late.has(capture.paymentIntentId)).map((capture) => {
    const carried = neverReceived.has(capture.paymentIntentId) ? 0 : Math.min(left, capture.refundedCents);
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
 * A booking cancelled after its first invoice was linked, whose shortfall
 * (`INV-PAY-136`) had no invoice yet: none is raised now. Card money taken for it
 * is then on nothing in Xero, so the treasurer is told of it, unless a receipt of
 * its own has it or has already told an officer. Nothing where the shortfall has
 * an invoice or a task, or was never paid: then nothing is owed. Asked of the
 * booking as it stands after the shortfall's check: a cancel can commit between
 * that and the link, which it waited for.
 */
export async function tellOfShortfallNotBilled(
  shortfall: { gapCents: number; queueOperationId: string | null; reviewOperationId: string | null },
  input: { bookingId: string; paymentId: string; xeroInvoiceId: string; createdByMemberId?: string },
): Promise<void> {
  const { bookingId, paymentId, xeroInvoiceId, createdByMemberId } = input;
  if (shortfall.gapCents <= 0 || shortfall.queueOperationId || shortfall.reviewOperationId) return;
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } });
  if (booking.status !== BookingStatus.CANCELLED) return;
  const atLink = (await readPrimaryInvoiceFeeAtLink(bookingId, xeroInvoiceId))?.atLink;
  if (!atLink?.paymentIntentIdsRecordedAtLink) return;
  const partial = atLink.partiallyRecordedCaptureAtLink;
  const captures = await prisma.paymentTransaction.findMany({
    where: { paymentId, source: "STRIPE", status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] }, stripePaymentIntentId: { not: null, notIn: [...atLink.paymentIntentIdsRecordedAtLink] } },
    select: { id: true, stripePaymentIntentId: true, amountCents: true },
  });
  const late = await findLateCaptureIntentsOnPayment(paymentId, captures.flatMap((capture) => capture.stripePaymentIntentId ?? []));
  const receipts = await prisma.xeroSyncOperation.findMany({
    where: { localModel: "PaymentTransaction", localId: { in: captures.map((capture) => capture.id) }, queueType: XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE, status: { not: "CANCELLED" } },
    select: { localId: true },
  });
  const unrecordedCents = captures
    .filter((capture) => !late.has(capture.stripePaymentIntentId!) && !receipts.some((receipt) => receipt.localId === capture.id))
    .reduce((sum, capture) => sum + capture.amountCents - (partial?.paymentIntentId === capture.stripePaymentIntentId ? partial.cents : 0), 0);
  const leftOffCents = Math.min(shortfall.gapCents, unrecordedCents);
  if (leftOffCents <= 0) return;
  await raisePrimaryInvoiceReviewTask({ kind: "CARD_MONEY_LEFT_OFF", bookingId, xeroInvoiceId, gapCents: leftOffCents, figures: { cardMoneyLeftOffCents: leftOffCents, bookingCancelled: true }, createdByMemberId });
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

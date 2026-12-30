/**
 * #4069 stage 2 (`INV-PAY-159`): the money facts the booking narrative is
 * worded from, all read through ONE client - the caller's
 * `withReadOnlySnapshot` - so the headline, the amount it quotes and the pay
 * step beside it describe one moment. The booking page
 * (`booking-detail-history.ts`) and the public pay link
 * (`payment-link-context.ts`) both read it.
 *
 * - `cashCover`: whether the cash the club holds covers the booking
 *   (`readBookingCashCover`, the one home). It alone decides "paid".
 * - `amountOwed`: what a pay step asks (`readBookingAmountOwed`,
 *   `INV-PAY-119`), unchanged: it sizes the pay link's card intent and the
 *   booking page's pay card.
 * - `booking`: the fields the narrative and `bookingPaymentTaken` read, its
 *   status and review outcome and its cancellation's restore rows included,
 *   so a cancellation landing between the page's own read and this one is
 *   told whole. The caller asks `bookingPaymentTaken` itself, once (ALP-941's
 *   census).
 * - `narrativeStatus`: the status the narrative is worded from. A booking left
 *   payable with its review open reads as awaiting review, because every pay
 *   door refuses it (ALP-1276, `INV-MOD-013`).
 * - `events`: the booking's durable lifecycle events, oldest first.
 *
 * It writes nothing, takes no lock and has no default client:
 * `amount-owed-one-home.test.ts` holds every awaited read to `tx`.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { readBookingCashCover } from "@/lib/booking-cash-evidence";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { netCollectedCaptureEvidenceSelect } from "@/lib/additional-ledger-gap";

const narrativeMoneyBookingSelect = {
  id: true,
  status: true,
  finalPriceCents: true,
  checkIn: true,
  checkOut: true,
  organiserSettled: true,
  parentBookingId: true,
  requiresAdminReview: true,
  adminReviewStatus: true,
  adminReviewNotes: true,
  adminReviewReason: true,
  // The restore rows the Cancellation Outcome reads (`isCancellationCreditRestoreRow`).
  creditsFromCancellation: { select: { amountCents: true, description: true, type: true, restoredFromBookingId: true } },
  payment: {
    select: {
      source: true,
      status: true,
      amountCents: true,
      refundedAmountCents: true,
      changeFeeCents: true,
      // ALP-948: whether a hand-recorded payment event still stands (`standingPaymentEvents`).
      manuallyMarkedPaidAt: true,
      _count: netCollectedCaptureEvidenceSelect._count,
    },
  },
} satisfies Prisma.BookingSelect;

export async function readBookingNarrativeMoneyFacts(tx: Prisma.TransactionClient, bookingId: string) {
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: narrativeMoneyBookingSelect });
  if (!booking) return null;
  // One after another: an interactive transaction runs one statement at a time.
  const events = await tx.bookingEvent.findMany({
    where: { bookingId },
    orderBy: { occurredAt: "asc" },
    select: { id: true, type: true, occurredAt: true, amountCents: true, reason: true, snapshot: true },
  });
  const amountOwed = await readBookingAmountOwed(booking, tx);
  const cashCover = await readBookingCashCover(tx, bookingId);
  const narrativeStatus = openReviewBlocksNewPayment(booking) ? BookingStatus.AWAITING_REVIEW : booking.status;
  return { booking, narrativeStatus, events, amountOwed, cashCover };
}

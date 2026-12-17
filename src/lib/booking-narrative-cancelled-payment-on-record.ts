/**
 * ALP-941: the wording for a cancelled booking that a payment WAS taken for
 * (`bookingPaymentTaken`) but that has no payment event to tell the story
 * from. `BookingEvent` was added on 14 June 2026 with no backfill, and the
 * booking this was reported on had a captured, refunded payment and no payment
 * event at all; an organiser-paid group joiner's settle records a payment
 * event with no amount. Both used to read "No payment had been taken, so there
 * is nothing to refund" beside a Cancellation Outcome showing the payment.
 *
 * It says only what the payment record proves: that a payment of this amount
 * was recorded for the booking. On purpose it
 *
 * - reads no refund or credit event and names no refund figure or destination
 *   (#2008, #3340, #3827: a refund event may settle something other than this
 *   cancellation), and points to where the outcome is shown instead; and
 * - never says "you paid" or "your card": the reader may be a joiner whose
 *   share the group organiser paid (owner decision, 18 Dec 2026).
 *
 * `buildCancelledNarrative` in `booking-narrative.ts` is the one caller and
 * decides when this applies. Pure, like that module: every value arrives
 * already formatted.
 */
import type { BookingNarrative } from "@/lib/booking-narrative";

export function cancelledPaymentOnRecordNarrative({
  range,
  cancelledOn,
  amount,
  cancellationDetailsShown,
  nextStep,
}: {
  /** The stay's nights, formatted. */
  range: string;
  /** The club-time day of the cancellation, or null when no event records it. */
  cancelledOn: string | null;
  /** The payment's amount, formatted. */
  amount: string;
  /**
   * True where the reader has the booking's cancellation details in front of
   * them (the booking page's Cancellation Outcome). False on the payment-link
   * page, which shows none: the sentence must not point at something absent.
   */
  cancellationDetailsShown: boolean;
  nextStep: string;
}): BookingNarrative {
  const cancelled = cancelledOn ? `was cancelled on ${cancelledOn}` : "was cancelled";
  const whatWasReturned = cancellationDetailsShown
    ? "The booking's cancellation details show what was returned."
    : "Ask the club if you need to know what was returned.";
  return {
    state: "cancelled_post_payment",
    headline: "Booking cancelled",
    message: `This booking for ${range} ${cancelled}. A payment of ${amount} had been recorded for it. ${whatWasReturned}`,
    nextStep,
  };
}

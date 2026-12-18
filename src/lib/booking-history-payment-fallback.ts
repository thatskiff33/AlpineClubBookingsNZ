import type { BookingHistoryItem } from "@/lib/booking-history";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";

/**
 * The booking payment's two fallback rows: "a payment was taken" and "the
 * payment failed", each shown only when no audit row already says so.
 *
 * ALP-941: these, and the two additional-payment fallback rows in
 * `buildBookingHistoryItems`, stand in for an audit row that was never
 * written (the Stripe webhook and a hand-recorded settle write no
 * `booking.payment.confirmed` row). Nothing on the payment stores when its
 * money was taken or when an attempt failed, and each row used to be dated by
 * the payment's last edit, which every later touch (a refund, a Xero link, a
 * reminder stamp) moved, so the row climbed above a cancellation that came
 * after it. Now a row either carries a real time - the booking's payment
 * event - or says its date is unknown and takes the earliest it can have
 * happened as its place: the payment's creation, or the creation of the
 * additional request it answers. A payment an officer recorded by hand does
 * store when (`manuallyMarkedPaidAt`, cleared if the record is reversed), so
 * its row takes that time when no event gives one: "date unknown" is only for
 * a row with no real time stored.
 */
export function primaryPaymentFallbackItems(
  {
    payment,
    paymentTaken,
    hasPrimaryPaymentSuccess,
    hasPrimaryPaymentFailure,
  }: {
    payment: { status: string; amountCents: number; createdAt: Date; manuallyMarkedPaidAt?: Date | null } | null;
    /** `bookingPaymentTaken`'s answer and the payment event's time; see `buildBookingHistoryItems`. */
    paymentTaken: { amountCents: number; paidAt: Date | null } | null;
    hasPrimaryPaymentSuccess: boolean;
    hasPrimaryPaymentFailure: boolean;
  },
  format: ClubFormat,
): BookingHistoryItem[] {
  const items: BookingHistoryItem[] = [];

  if (payment && paymentTaken && !hasPrimaryPaymentSuccess) {
    // The event's time first: it is the day the headline names.
    const paidAt = paymentTaken.paidAt ?? payment.manuallyMarkedPaidAt ?? null;
    items.push({
      id: "payment-fallback-success",
      category: "Payment",
      ...(paidAt
        ? { occurredAt: paidAt, title: "Payment recorded" }
        : { occurredAt: payment.createdAt, title: "Payment on record (date unknown)", dateUnknown: true }),
      detail: "A successful payment is attached to this booking.",
      amountDisplay: formatCents(paymentTaken.amountCents, format),
      tone: "success",
    });
  }

  if (payment?.status === "FAILED" && !hasPrimaryPaymentFailure) {
    items.push({
      id: "payment-fallback-failure",
      occurredAt: payment.createdAt,
      dateUnknown: true,
      category: "Payment",
      title: "Payment failed (date unknown)",
      detail: "The latest payment attempt did not complete successfully.",
      amountDisplay:
        payment.amountCents > 0 ? formatCents(payment.amountCents, format) : null,
      tone: "danger",
    });
  }

  return items;
}

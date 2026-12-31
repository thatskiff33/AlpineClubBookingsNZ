/**
 * The officers' alert that a booking was cancelled because the lodge was full
 * when its card payment arrived, and Stripe did not make the refund at once
 * (#740). The retry job still owes it. Moved unchanged out of
 * `payment-reconciliation.ts`, which is past its size ceiling (ALP-1376).
 */
import type { OwedBookingNotice } from "@/lib/booking-notice-unsent-alert";
import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminPaymentFailureAlert } from "@/lib/email";
import logger from "@/lib/logger";

/** Not awaited past the hand-over, so a slow send never holds the settle's caller. Never throws. */
export async function alertRefundFailure({
  booking,
  paymentIntentId,
  amountCents,
  error,
  format,
}: {
  booking: Pick<OwedBookingNotice, "id" | "checkIn" | "checkOut" | "member" | "organisation">;
  paymentIntentId: string;
  amountCents: number;
  error: unknown;
  /** The club's format (#3565), resolved before any transaction by the caller. */
  format: ClubFormat;
}): Promise<void> {
  const errorMessage = error instanceof Error ? error.message : String(error);

  sendAdminPaymentFailureAlert({
    memberName: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    amountCents,
    errorMessage: `Payment succeeded but final capacity claim failed and automatic refund failed: ${errorMessage}`,
    paymentIntentId,
  }, format).catch((alertErr) =>
    logger.error(
      { err: alertErr, bookingId: booking.id, paymentIntentId },
      "Failed to alert admins about capacity refund failure"
    )
  );
}

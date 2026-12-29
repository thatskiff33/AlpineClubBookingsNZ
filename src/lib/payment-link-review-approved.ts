/**
 * The payment link a booking review approval emails to an owner who cannot sign
 * in (ALP-1281). It runs after the approval has committed, so it re-reads the
 * booking under the per-lodge lock before replacing any earlier link, and
 * revokes the new one if its email does not go. Raw tokens leave here only in
 * the email: logs carry the booking and link ids.
 */
import { bookingOwner } from "@/lib/booking-owner";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { bookingHoldsCapacity } from "@/lib/booking-status";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import type { ClubFormat } from "@/lib/club-format";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { sendBookingReviewApprovedPaymentLinkEmail } from "@/lib/email/booking-requests";
import logger from "@/lib/logger";
import { revokePaymentLinkById } from "@/lib/payment-link";
import { isBornExpired, paymentLinkExpiryForCheckIn } from "@/lib/payment-link-expiry";
import { mintFreshPaymentLink } from "@/lib/payment-link-mint";
import { canReceiveEmail } from "@/lib/placeholder-contact-email";
import { prisma } from "@/lib/prisma";
import { reviewApprovedCopy } from "@/lib/review-approved-copy";
import { savedPaymentMethodForBooking } from "@/lib/saved-payment-method";

/**
 * Whether the booking's own owner still has to pay it. PENDING counts, unlike in
 * `isBookingOwnAmountOwed`; a group place its organiser pays for does not.
 */
export function reviewNeedsPayment(
  booking: { status: string; organiserSettled: boolean; payment: { status: string } | null },
) {
  return (booking.status === "PENDING" || booking.status === "PAYMENT_PENDING") &&
    !booking.organiserSettled && booking.payment?.status !== "SUCCEEDED";
}

async function prepareLink(bookingId: string, lodgeId: string, email: string) {
  const zone = await readClubTimeZoneOutsideRequest();
  return prisma.$transaction(async (tx) => {
    await acquireLodgeCapacityLock(tx, lodgeId);
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: {
        member: { select: { email: true, firstName: true } },
        organisation: { select: { name: true, email: true } },
        originBookingRequest: { select: { id: true } },
        payment: true,
        parentBooking: { select: { payment: true } },
        guests: { select: { id: true } },
      },
    });
    if (!booking || booking.deletedAt || booking.adminReviewStatus !== "APPROVED" ||
        !reviewNeedsPayment(booking)) return "superseded";
    // The address was judged unable to sign in; a different one was not.
    if (bookingOwner(booking).member.email !== email || !canReceiveEmail(email)) return "not_sent";
    // A saved card is charged by the confirm-pending job, never beside a live
    // link (#1967).
    if (booking.noEmails || (booking.status === "PENDING" && savedPaymentMethodForBooking(booking))) return "no_link";
    const expiresAt = paymentLinkExpiryForCheckIn(booking.checkIn, zone);
    const now = new Date();
    if (booking.creditElectionCents != null || isBornExpired(expiresAt, now)) return "contact_club";
    const owed = await readBookingAmountOwed(booking, tx);
    if (owed.dueCents <= 0) return "superseded";
    const minted = await mintFreshPaymentLink(tx, bookingId, expiresAt, now, booking.originBookingRequest?.id);
    return { booking, owed, minted };
  });
}

export async function issueReviewApprovedPaymentLink(
  bookingId: string, lodgeId: string, email: string, adminNotes: string, format: ClubFormat,
): Promise<"superseded" | "no_link" | "contact_club" | "sent" | "not_sent"> {
  const prepared = await prepareLink(bookingId, lodgeId, email).catch((err) => {
    logger.error({ err, bookingId }, "Could not issue a review payment link");
    return "contact_club" as const;
  });
  if (typeof prepared === "string") return prepared;
  const { booking, owed, minted } = prepared;
  const ids = { bookingId, paymentLinkId: minted.paymentLinkId };
  try {
    const result = await sendBookingReviewApprovedPaymentLinkEmail({
      bookingId, lodgeId, email, adminNotes, amountDueCents: owed.dueCents,
      firstName: bookingOwner(booking).member.firstName,
      approvalNote: reviewApprovedCopy.link(bookingHoldsCapacity({
        status: booking.status,
        isRequestConverted: Boolean(booking.originBookingRequest),
        hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
      })),
      token: minted.token,
      expiresAt: minted.expiresAt,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      guestCount: booking.guests.length,
    }, format);
    if (result.status === "sent") {
      logger.info(ids, "Sent review payment link");
      return "sent";
    }
  } catch (err) {
    // The name only: the error can quote the email, and so the link.
    logger.error({ ...ids, errorName: err instanceof Error ? err.name : "unknown" }, "Review payment link delivery failed");
  }
  await revokePaymentLinkById(minted.paymentLinkId);
  logger.warn(ids, "Revoked undelivered review payment link");
  return "not_sent";
}

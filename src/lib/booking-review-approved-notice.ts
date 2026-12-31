import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { isCurrentMemberAddress, resolveBookingEmailLink } from "@/lib/booking-email-authority";
import { bookingOwnerEmailContext } from "@/lib/booking-email-contract";
import { bookingOwner } from "@/lib/booking-owner";
import { isHoldPaidNow } from "@/lib/booking-payment-flow";
import type { ClubFormat } from "@/lib/club-format";
import { bindClubTime } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { sendBookingReviewApprovedEmail } from "@/lib/email/booking";
import { isWithheldByNoEmails } from "@/lib/email/send-outcome";
import { SUPPORT_EMAIL } from "@/lib/email-sender";
import logger from "@/lib/logger";
import { issueReviewApprovedPaymentLink, reviewNeedsPayment, reviewPaymentArranged } from "@/lib/payment-link-review-approved";
import { prisma } from "@/lib/prisma";
import { reviewApprovedCopy as copy, type ReviewApprovedMessage, withStayNote } from "@/lib/review-approved-copy";

/**
 * What became of the approval email, as the officer and the audit row see it.
 * `withheld` is the booking's own "No emails" switch, not a failure.
 */
export type ApprovalEmail = "sent" | "contact_club" | "withheld" | "not_sent" | "superseded";

/**
 * Tell a booking's owner their review was approved (ALP-1281), saying what they
 * can do next from the page they can reach: sign in and pay, use a fresh payment
 * link, or ask the club. Call it after the approval commits; it never throws, so
 * a mail failure cannot undo or misreport the decision.
 */
export async function sendReviewApprovedNotice(
  bookingId: string, adminNotes: string, format: ClubFormat, bedsNotGivenBack = false,
  stayNote: string | null = null,
): Promise<ApprovalEmail> {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        member: { select: { email: true, firstName: true, inheritEmailFromId: true, inheritEmailFrom: { select: { email: true } } } },
        organisation: { select: { name: true, email: true } },
        payment: true,
        parentBooking: { select: { payment: true } },
      },
    });
    if (!booking || booking.deletedAt || booking.adminReviewStatus !== "APPROVED" ||
        booking.status === "CANCELLED") return "superseded";
    const { memberId, member: owner } = bookingOwner(booking);
    const { email, firstName } = owner;
    const { checkIn, checkOut, lodgeId } = booking;
    const ordinary = async (message: ReviewApprovedMessage, contact = false): Promise<ApprovalEmail> => {
      const result = await sendBookingReviewApprovedEmail({
        bookingId, email, firstName, checkIn, checkOut, lodgeId, adminNotes,
        recipientMemberId: message.buttonLabel ? memberId : null,
        ...message,
        approvalNote: withStayNote(message.approvalNote, stayNote),
      });
      if (isWithheldByNoEmails(result)) return "withheld";
      if (result.status !== "sent") return "not_sent";
      return contact ? "contact_club" : "sent";
    };
    if (bedsNotGivenBack) return await ordinary(copy.noBeds);
    if (booking.status === "DRAFT" && booking.draftExpiresAt) {
      const club = bindClubTime(await readClubTimeZoneOutsideRequest(), format);
      return await ordinary(copy.draft(club.instantDateTime(booking.draftExpiresAt)));
    }
    if (!reviewNeedsPayment(booking) || (await readBookingAmountOwed(booking)).dueCents <= 0) {
      return await ordinary(copy.view);
    }
    const arranged = reviewPaymentArranged(booking);
    if (arranged) return await ordinary(arranged === "invoice" ? copy.invoiced : copy.view);
    const link = await resolveBookingEmailLink({
      ...bookingOwnerEmailContext(bookingId, memberId),
      templateName: "booking-review-approved", deliveryAddress: email,
    });
    if (link.bookingUrl) {
      if (booking.status === "PENDING") return await ordinary(isHoldPaidNow(booking) ? copy.pay : copy.save);
      return await ordinary(booking.status === "CONFIRMED" ? copy.payConfirmed : copy.pay);
    }
    if (link.noLinkReason === "address_mismatch") return await ordinary(copy.signIn(SUPPORT_EMAIL));
    // A payment link goes only to an owner who has no way to sign in, and only to their current address.
    const cannotSignIn = link.noLinkReason === "cannot_sign_in" || link.authority === "non-login-public-contact";
    if (cannotSignIn && isCurrentMemberAddress(owner, email)) {
      const outcome = await issueReviewApprovedPaymentLink(bookingId, lodgeId, email, adminNotes, format, stayNote);
      if (outcome === "invoiced") return await ordinary(copy.invoiced);
      if (outcome === "no_link") return await ordinary(copy.view);
      if (outcome !== "contact_club") return outcome;
    }
    return await ordinary(copy.contact(SUPPORT_EMAIL), true);
  } catch (err) {
    logger.error({ err, bookingId }, "Could not send booking review approval");
    return "not_sent";
  }
}

/**
 * What a booking create does after its transaction has committed, only to tell
 * people about the booking (ALP-1082). The booking exists by then, so nothing
 * here may throw: a failed notice that became a failed reply would invite the
 * member to press Confirm again and make a second booking.
 *
 * Only for notices. A step that moves money or queues a Xero row is not one,
 * and keeps its own handling in `booking-create.ts`. The notices to the guests a
 * create added are in `booking-guest-notices.ts`, with every other change's.
 */
import type { Booking, Member } from "@prisma/client";

import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminNewBookingAlert } from "@/lib/email";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/** The booking's member, read only to word a notice; `null` when the read fails. */
export async function noticeMemberAfterCommit(
  memberId: string,
  bookingId: string,
): Promise<Member | null> {
  try {
    return await prisma.member.findUnique({ where: { id: memberId } });
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to read the member for a new booking's notices");
    return null;
  }
}

type NewBookingAlertFacts = Pick<
  Booking,
  | "id"
  | "checkIn"
  | "checkOut"
  | "finalPriceCents"
  | "status"
  | "adminReviewReason"
  | "memberReviewJustification"
> & { guests: readonly unknown[] };

/** The "new booking" email to admins. Not awaited, and its failure is only logged. */
export function alertAdminsOfNewBooking(
  member: Pick<Member, "firstName" | "lastName">,
  booking: NewBookingAlertFacts,
  format: ClubFormat,
): void {
  sendAdminNewBookingAlert(
    {
      memberName: `${member.firstName} ${member.lastName}`,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      guestCount: booking.guests.length,
      totalCents: booking.finalPriceCents,
      status: booking.status,
      reviewReason: booking.adminReviewReason,
      memberJustification: booking.memberReviewJustification,
    },
    format,
  ).catch((err) =>
    logger.error({ err, bookingId: booking.id }, "Failed to send admin new booking alert"),
  );
}

/**
 * The same email when a booking made earlier comes to need an officer's review: a
 * member accepts a waitlist offer, sends a draft to an officer, or a hold is due and
 * a child has a night with no adult. Officers were last told when it was made, if
 * at all.
 * Never throws, for the reason at the top of this file.
 */
export async function alertAdminsOfBookingToReview(bookingId: string, format: ClubFormat): Promise<void> {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { guests: { select: { id: true } }, member: true, organisation: { select: { name: true, email: true } } },
    });
    if (booking) alertAdminsOfNewBooking(bookingOwner(booking).member, booking, format);
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to read a booking for its review alert");
  }
}

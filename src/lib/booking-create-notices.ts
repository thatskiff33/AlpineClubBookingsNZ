/**
 * What a booking create does after its transaction has committed, only to tell
 * people about the booking (ALP-1082). The booking exists by then, so nothing
 * here may throw: a failed notice that became a failed reply would invite the
 * member to press Confirm again and make a second booking.
 *
 * Only for notices. A step that moves money or queues a Xero row is not one,
 * and keeps its own handling in `booking-create.ts`.
 */
import type { Booking, Member } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import { sendAdminNewBookingAlert } from "@/lib/email";
import logger from "@/lib/logger";
import {
  matchMemberGuestNotificationRows,
  type MemberGuestConsentWritePlanEntry,
} from "@/lib/member-guest-add-policy";
import type { MemberGuestAddActor } from "@/lib/member-guest-consent";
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
 * Tells the cross-family member guests a create just added. Shared by every
 * path of the create route and by the officer's copy.
 *
 * Awaited, unlike the emails above: a lost consent request is not a lost
 * courtesy but a bed held (D-4) for a member nobody ever asked, which only the
 * nightly sweep will clear, and a `void` promise is exactly what a serverless
 * freeze after the response drops.
 */
export async function noticeMemberGuestsAdded({
  booking,
  entriesByMemberId,
  actor,
}: {
  booking: { id: string; guests: Array<{ id: string; memberId: string | null }> };
  entriesByMemberId: ReadonlyMap<string, MemberGuestConsentWritePlanEntry>;
  actor: MemberGuestAddActor;
}): Promise<void> {
  // Nothing was planned, so nothing was written and nobody is owed anything:
  // every booking on a club with the module off, and every booking whose guests
  // are all inside the owner's family. Checked first so the ordinary create does
  // no work at all.
  if (entriesByMemberId.size === 0) return;
  // Every step is inside the `try`, the match and the import included.
  try {
    const rows = matchMemberGuestNotificationRows({
      createdGuests: booking.guests,
      entriesByMemberId,
    });
    if (rows.length === 0) return;
    // Loaded lazily: only a booking that added a cross-family member guest needs it.
    const { sendMemberGuestAddNotifications } = await import(
      "@/lib/member-guest-consent-notifications"
    );
    await sendMemberGuestAddNotifications({ bookingId: booking.id, rows, actor });
  } catch (err) {
    logger.error(
      { err, bookingId: booking.id },
      "Failed to dispatch member-guest add notifications",
    );
  }
}

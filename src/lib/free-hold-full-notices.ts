/**
 * ALP-1431: A FREE HOLD CANCELLED BECAUSE THE LODGE IS FULL OWES ITS OWNER AN EMAIL AND
 * THE OFFICERS AN ALERT, both until sent. The hold job records them in the cancel's own
 * transaction, as it does for a bump, and a later sweep sends what it missed.
 *
 * The bump's own rules (`BUMP_KIND_COMMON`: the wait, the seven days, "moved on") and
 * the same member event key, but TWO KINDS OF ITS OWN rather than a new variant of the
 * bump's: during a deploy the release before this one sweeps the bump's kinds, and would
 * send a variant it does not know as the "non-member booking" email. A kind it does not
 * know, it leaves for this release.
 *
 * Locks (`INV-LOCK-001`): one insert, under the keys the cancel already holds. The rest
 * runs after the commit and takes no advisory key.
 */
import type { Prisma } from "@prisma/client";
import { alertOfficersOfBump } from "@/lib/booking-bump-alert";
import { BUMP_KIND_COMMON, bumpNoticeIdempotencyKey, creditRestoredMessageOf, creditRestoredPayload, type BumpNoticeBooking } from "@/lib/booking-bump-notice-common";
import { FREE_HOLD_LODGE_FULL_REASON } from "@/lib/booking-bump-reason";
import { bookingOwner } from "@/lib/booking-owner";
import { sendBookingFreeHoldLodgeFullEmail } from "@/lib/email/free-hold-lodge-full";
import logger from "@/lib/logger";
import { deliverOwedNotice, type OwedNoticeDeliverer } from "@/lib/owed-notice/deliver";
import { recordOwedNotices, type OwedNoticeMarker } from "@/lib/owed-notice/store";

const MEMBER: OwedNoticeDeliverer<BumpNoticeBooking> = {
  ...BUMP_KIND_COMMON,
  kind: "free-hold-full-member",
  audience: "member",
  idempotencyKey: (marker) => bumpNoticeIdempotencyKey(marker.subjectId, marker.eventAt),
  deliver: async (booking, marker, { idempotencyKey, job }) => {
    const owner = bookingOwner(booking);
    try {
      await sendBookingFreeHoldLodgeFullEmail({
        bookingId: booking.id,
        recipientMemberId: owner.memberId,
        email: owner.member.email,
        firstName: owner.member.firstName,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        guestCount: booking.guests.length,
        lodgeId: booking.lodgeId,
        recipientCanBookOnline: owner.member.canLogin ?? false,
        creditRestoredMessage: await creditRestoredMessageOf(marker),
        idempotencyKey,
      });
      return "settled";
    } catch (err) {
      logger.error({ err, bookingId: booking.id, job }, "Failed to send the email about a free booking cancelled because the lodge is full");
      return "threw";
    }
  },
};

const OFFICERS: OwedNoticeDeliverer<BumpNoticeBooking> = {
  ...BUMP_KIND_COMMON,
  kind: "free-hold-full-officers",
  audience: "officers",
  deliver: (booking, _marker, { job }) => alertOfficersOfBump(booking, FREE_HOLD_LODGE_FULL_REASON, job),
};

/** The two kinds, member first, as the registry lists them. */
export const FREE_HOLD_FULL_NOTICE_DELIVERERS = [MEMBER, OFFICERS] as const;

/** Inside the cancel's transaction, as its last write: both notices, keyed and stamped with its time. */
export function recordFreeHoldFullNoticesOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  { bookingId, cancelledAt, creditRestoredCents }: { bookingId: string; cancelledAt: Date; creditRestoredCents: number },
): Promise<OwedNoticeMarker[]> {
  return recordOwedNotices(
    tx,
    FREE_HOLD_FULL_NOTICE_DELIVERERS.map(({ kind, audience }) => ({
      kind,
      subjectId: bookingId,
      eventAt: cancelledAt,
      payload: audience === "member" ? creditRestoredPayload(creditRestoredCents) : null,
    })),
  );
}

/** After the commit: claim and send each, the member's first. Never throws; what it misses stays owed. */
export async function deliverFreeHoldFullNotices(booking: BumpNoticeBooking, owed: readonly OwedNoticeMarker[]): Promise<void> {
  for (const deliverer of FREE_HOLD_FULL_NOTICE_DELIVERERS) {
    const marker = owed.find(({ kind }) => kind === deliverer.kind);
    if (marker) await deliverOwedNotice(deliverer, marker, booking);
  }
}

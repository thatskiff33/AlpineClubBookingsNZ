/**
 * The officers' email when a change newly keeps a paid booking from check-in
 * (`INV-ADDPAY-004`): nothing on the booking's own status says so. One send for
 * every door, for the booking changed and for the other half of a split one
 * (`INV-HOST-055`).
 */
import type { NewlyBlockedBooking } from "@/lib/adult-supervision-party";
import { ADULT_SUPERVISION_REVIEW_REASON } from "@/lib/booking-review";
import { sendAdminMinorsOnlyReviewAlert } from "@/lib/email";
import logger from "@/lib/logger";

/** Best-effort and never awaited: call it after the commit. An email failure must not undo the change. */
export function alertBlockedForReview(
  bookingId: string,
  { booking, minorsOnlyReviewNewlyFlagged = false, otherHalvesBlocked, memberName }: {
    booking: NewlyBlockedBooking;
    /** The booking changed is itself newly blocked. */
    minorsOnlyReviewNewlyFlagged?: boolean;
    otherHalvesBlocked: readonly NewlyBlockedBooking[];
    memberName: string;
  },
): void {
  for (const blocked of [...(minorsOnlyReviewNewlyFlagged ? [booking] : []), ...otherHalvesBlocked]) {
    sendAdminMinorsOnlyReviewAlert({
      memberName,
      checkIn: blocked.checkIn,
      checkOut: blocked.checkOut,
      guestCount: blocked.guests.length,
      reviewReason: blocked.adminReviewReason ?? ADULT_SUPERVISION_REVIEW_REASON,
    }).catch((err) => logger.error({ err, bookingId }, "Failed to send minors-only review admin alert"));
  }
}

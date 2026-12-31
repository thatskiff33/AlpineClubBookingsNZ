import type { BookingStatus } from "@prisma/client";

import { calculateBookingHoldDecision } from "@/lib/policies/booking-route-decisions";
import { getNonMemberHoldPolicy } from "@/lib/cancellation";
import { nonMemberHoldEnd } from "@/lib/non-member-hold-end";

/**
 * The non-member hold after a date change (#5398), shared by the member edit
 * and the admin date shift: the hold window, and whether a PENDING booking is
 * released to PAYMENT_PENDING, both key off the new check-in. A booking with no
 * non-member guests holds nothing. The status itself is written by each caller,
 * as a literal the sale-status census can read.
 */
export async function recalculateNonMemberHold(
  booking: {
    guests: ReadonlyArray<{ isMember: boolean }>;
    nonMemberHoldUntil: Date | null;
    status: BookingStatus;
    lodgeId: string | null;
  },
  newCheckIn: Date,
  // Required: the policy read runs on the caller's transaction, never the
  // module client while the global and lodge keys are held (INV-LOCK-004).
  tx: NonNullable<Parameters<typeof getNonMemberHoldPolicy>[2]>,
): Promise<{ nonMemberHoldUntil: Date | null; releasesToPaymentPending: boolean }> {
  const hasNonMembers = booking.guests.some((guest) => !guest.isMember);
  let newNonMemberHoldUntil = booking.nonMemberHoldUntil;
  let releasesToPaymentPending = false;
  if (hasNonMembers) {
    const holdPolicy = await getNonMemberHoldPolicy(newCheckIn, booking.lodgeId, tx);
    const holdDecision = calculateBookingHoldDecision({
      hasNonMembers,
      checkIn: newCheckIn,
      holdDays: holdPolicy.holdDays,
      holdEnabled: holdPolicy.enabled,
    });
    if (holdDecision.shouldBePending) {
      newNonMemberHoldUntil = nonMemberHoldEnd(newCheckIn, holdPolicy.holdDays);
    } else {
      newNonMemberHoldUntil = null;
      releasesToPaymentPending = booking.status === "PENDING";
    }
  } else {
    newNonMemberHoldUntil = null;
  }
  return { nonMemberHoldUntil: newNonMemberHoldUntil, releasesToPaymentPending };
}

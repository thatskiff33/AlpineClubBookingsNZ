import type { Prisma } from "@prisma/client";
import { countActiveGuestsForNight, type GuestStayRange } from "@/lib/booking-guest-stay-ranges";
import { bookingHoldsCapacity } from "@/lib/booking-status";
import { addDaysDateOnly, eachDateOnlyInRange } from "@/lib/date-only";

/**
 * Which nights an edit to a booking freed a bed on (ALP-1219, `INV-CAP-041`).
 *
 * The one rule for an edit that keeps the booking: it compares the beds the
 * booking held on each night before the edit with the beds it holds after. A
 * cancelled booking frees every night it held, so those paths need no
 * comparison and send its whole stay.
 */

/** What an edit frees, in the shape the offer pass takes (`checkOut` is a departure day). */
export type FreedBookingNights = { checkIn: Date; checkOut: Date; lodgeId: string | null };

type EditedBooking = {
  lodgeId: string | null;
  status: string;
  checkIn: Date;
  checkOut: Date;
  wholeLodgeHold: boolean;
  adminCapacityHoldAt: Date | null;
  guests: GuestStayRange[];
};

/** The beds a booking holds on one night. A whole-lodge hold holds every bed. */
function bedsHeldOnNight(booking: EditedBooking, isRequestConverted: boolean, night: Date): number {
  const holds = bookingHoldsCapacity({
    status: booking.status,
    isRequestConverted,
    hasAdminCapacityHold: booking.adminCapacityHoldAt != null,
  });
  if (!holds || night < booking.checkIn || night >= booking.checkOut) return 0;
  return booking.wholeLodgeHold ? Infinity : countActiveGuestsForNight(booking.guests, night, booking);
}

/**
 * The span from the first freed night to the last, or null when none was freed.
 *
 * A night before the club's `today` is not counted: nobody can be offered it.
 * Freed nights with a gap between them are sent as one span, because the offer
 * pass takes one and checks each candidate's whole stay for room itself.
 *
 * `isRequestConverted` is one value for both sides, because no edit changes
 * whether a booking came from a booking request.
 */
export function nightsFreedByEdit(
  before: EditedBooking,
  after: EditedBooking,
  { isRequestConverted, today }: { isRequestConverted: boolean; today: Date },
): FreedBookingNights | null {
  const freed = eachDateOnlyInRange(before.checkIn, before.checkOut).filter(
    (night) =>
      night >= today &&
      bedsHeldOnNight(after, isRequestConverted, night) < bedsHeldOnNight(before, isRequestConverted, night),
  );
  if (freed.length === 0) return null;
  return {
    checkIn: freed[0]!,
    checkOut: addDaysDateOnly(freed[freed.length - 1]!, 1),
    lodgeId: before.lodgeId,
  };
}

/**
 * Read what an edit freed, inside its transaction and after its last write.
 *
 * `before` is the booking as the edit read it under its locks. The caller hands
 * the answer to `startWaitlistPassForFreedNights` once the edit has committed.
 */
export async function readNightsFreedByEdit(
  tx: Prisma.TransactionClient,
  before: EditedBooking & { id: string },
  today: Date,
): Promise<FreedBookingNights | null> {
  const after = await tx.booking.findUnique({
    where: { id: before.id },
    select: {
      lodgeId: true,
      status: true,
      checkIn: true,
      checkOut: true,
      wholeLodgeHold: true,
      adminCapacityHoldAt: true,
      originBookingRequest: { select: { id: true } },
      guests: { select: { stayStart: true, stayEnd: true, nights: { select: { stayDate: true } } } },
    },
  });
  if (!after) return null;
  return nightsFreedByEdit(before, after, { isRequestConverted: after.originBookingRequest != null, today });
}

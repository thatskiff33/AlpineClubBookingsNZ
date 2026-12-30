/**
 * Which bookings the reviewed bed move treats as one party (`INV-CAP-009`,
 * ALP-1360). The party rule itself is `splitBookingParties`; this only decides
 * which of the move's bookings are live enough to be somebody's other half.
 *
 * Pure: `bed-allocation-move.ts` loads the bookings and holds the locks.
 */
import type { BookingStatus } from "@prisma/client";

import { BED_ALLOCATABLE_BOOKING_STATUSES } from "@/lib/bed-allocation-lifecycle";
import { splitBookingParties } from "@/lib/split-guest-children";

interface BedTakingBooking {
  status: BookingStatus;
  deletedAt: Date | null;
  wholeLodgeHold: boolean;
}

/** Whether a booking's guests are given beds one by one. */
export function takesIndividualBeds(booking: BedTakingBooking): boolean {
  return (
    !booking.deletedAt &&
    !booking.wholeLodgeHold &&
    BED_ALLOCATABLE_BOOKING_STATUSES.some((status) => status === booking.status)
  );
}

type MoveBooking = BedTakingBooking &
  Omit<Parameters<typeof splitBookingParties>[0][number], "guests">;

/**
 * Says whether two booking ids are one party for the room-mix check. A cancelled,
 * deleted or whole-lodge half is left out, so its adult counts as a stranger. No
 * guests are passed on: only the party ids are read, not the adults' nights.
 */
export function samePartyCheck(bookings: readonly MoveBooking[]) {
  const live = new Map(
    bookings
      .filter(takesIndividualBeds)
      .map((booking) => [booking.id, { ...booking, guests: [] }]),
  );
  const parties = splitBookingParties([...live.values()]);
  const partyOf = (bookingId: string) =>
    parties.get(bookingId)?.partyId ?? bookingId;
  return (left: string, right: string) => partyOf(left) === partyOf(right);
}

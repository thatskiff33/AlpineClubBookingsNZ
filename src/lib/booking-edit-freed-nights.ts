import { BookingStatus, type Prisma } from "@prisma/client";
import { collapseNightRuns } from "@/lib/bed-allocation-board-window";
import { countActiveGuestsForNight, getActiveGuestsForNight, type GuestStayRange } from "@/lib/booking-guest-stay-ranges";
import { bookingHoldsCapacity, bookingKeepsItsBeds } from "@/lib/booking-status";
import { eachDateOnlyInRange, formatDateOnly } from "@/lib/date-only";
import { deriveStayEnvelopeFromNightKeys } from "@/lib/stay-envelope-from-nights";
import { waitlistOfferLodgeId, type FreedNightRange } from "@/lib/waitlist-queue";

/**
 * Which nights an edit to a booking freed a bed on (ALP-1219).
 *
 * Guest removals, batch edits, date changes and officer shifts compare the
 * beds the booking needed on each night before the edit with those after.
 *
 * Limit: it does not know the lodge's custodians. Removing a guest who is also
 * the custodian that night frees no bed, but starts a pass. The pass counts the
 * custodian's bed itself, so it offers nothing the lodge does not have.
 */

/** What an edit frees, in the shape the offer pass takes (`checkOut` is a departure day). */
export type FreedBookingNights = FreedNightRange & { lodgeId: string | null };

type BookedParty = { checkIn: Date; checkOut: Date; wholeLodgeHold: boolean; guests: Array<GuestStayRange & { memberId?: string | null }> };
type EditedBooking = BookedParty & {
  lodgeId: string | null;
  status: string;
  adminCapacityHoldAt: Date | null;
  waitlistOfferedLodgeId: string | null;
};

/** The beds a booking needs on one night. A whole-lodge hold needs every bed. */
function bedsNeededOnNight(booking: BookedParty, night: Date): number {
  if (night < booking.checkIn || night >= booking.checkOut) return 0;
  return booking.wholeLodgeHold ? Infinity : countActiveGuestsForNight(booking.guests, night, booking);
}

/**
 * Whether the beds a booking has already cover what an edit leaves (ALP-1442,
 * `INV-LOCKOUT-042`): it keeps them whoever else has been given them since
 * (`bookingKeepsItsBeds`), nobody is added, and nobody is on a night they were not on
 * before. Such an edit asks the lodge for nothing, so a full lodge is no reason to refuse it.
 * A count of people is not enough: a couple may share one bed, and a custodian takes none,
 * so a member is matched by who they are. Anybody else takes a bed each, and is counted.
 *
 * `after` is the party and nights the edit's own bed check counts, so a stay under way is
 * compared on the nights that check looks at.
 */
export function ownBedsCoverEdit(
  booking: BookedParty & Parameters<typeof bookingKeepsItsBeds>[0],
  after: Omit<BookedParty, "wholeLodgeHold">,
  { addsGuests }: { addsGuests: boolean },
): boolean {
  if (addsGuests || !bookingKeepsItsBeds(booking)) return false;
  const party = { ...after, wholeLodgeHold: booking.wholeLodgeHold };
  return eachDateOnlyInRange(after.checkIn, after.checkOut).every((night) => {
    if (bedsNeededOnNight(party, night) > bedsNeededOnNight(booking, night)) return false;
    const [before, now] = [booking, party].map((side) => getActiveGuestsForNight(side.guests, night, side).map(({ memberId }) => memberId ?? null));
    return now!.every((memberId) => memberId === null || before!.includes(memberId)) &&
      now!.filter((memberId) => memberId === null).length <= before!.filter((memberId) => memberId === null).length;
  });
}

/**
 * The freed nights as one range, or null when none was freed. When a night the
 * booking kept lies between them, `runs` names each unbroken run, so the pass
 * passes over people who wait only for a night this edit did not free.
 *
 * A night before the club's `today` is not counted: nobody can be offered it.
 *
 * Only a booking that held beds before the edit can free one. Whether it still
 * holds them after is left out on purpose: an edit gives up a bed only by
 * removing a guest or a night, never through the status it leaves the booking in
 * (`INV-MOD-018`). Only a night with fewer guests counts.
 *
 * `countsLiveOffer` is for an officer's shift alone: the nights an entry with a
 * live offer gives up go back to the queue, at the lodge that offered them. An
 * offer holds no bed (`INV-CAP-011`), so the pass sees the nights it keeps as
 * free too, and the next person's stay can overlap them.
 */
export function nightsFreedByEdit(
  before: EditedBooking,
  after: BookedParty,
  { isRequestConverted, today, countsLiveOffer = false }: { isRequestConverted: boolean; today: Date; countsLiveOffer?: boolean },
): FreedBookingNights | null {
  const heldBeds = bookingHoldsCapacity({
    status: before.status,
    isRequestConverted,
    hasAdminCapacityHold: before.adminCapacityHoldAt != null,
  });
  const gaveUpOffer = countsLiveOffer && before.status === BookingStatus.WAITLIST_OFFERED;
  if (!heldBeds && !gaveUpOffer) return null;
  const freed = eachDateOnlyInRange(before.checkIn, before.checkOut).filter(
    (night) => night >= today && bedsNeededOnNight(after, night) < bedsNeededOnNight(before, night),
  );
  const runs = collapseNightRuns(freed.map(formatDateOnly)).map(({ firstNight, lastNight }) => {
    const { stayStart, stayEnd } = deriveStayEnvelopeFromNightKeys([firstNight, lastNight])!;
    return { checkIn: stayStart, checkOut: stayEnd };
  });
  if (runs.length === 0) return null;
  return {
    checkIn: runs[0]!.checkIn,
    checkOut: runs.at(-1)!.checkOut,
    lodgeId: gaveUpOffer ? waitlistOfferLodgeId(before) : before.lodgeId,
    ...(runs.length > 1 && { runs }),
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
  { countsLiveOffer = false }: { countsLiveOffer?: boolean } = {},
): Promise<FreedBookingNights | null> {
  const after = await tx.booking.findUnique({
    where: { id: before.id },
    select: {
      checkIn: true,
      checkOut: true,
      wholeLodgeHold: true,
      originBookingRequest: { select: { id: true } },
      guests: { select: { stayStart: true, stayEnd: true, nights: { select: { stayDate: true } } } },
    },
  });
  if (!after) return null;
  return nightsFreedByEdit(before, after, { isRequestConverted: after.originBookingRequest != null, today, countsLiveOffer });
}

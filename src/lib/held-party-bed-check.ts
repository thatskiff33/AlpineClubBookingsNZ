import type { Prisma } from "@prisma/client";

import { checkCapacityForGuestRanges, type CapacityProposedGuest } from "@/lib/capacity";
import { isCapacityFullNight } from "@/lib/capacity-full-nights";

/**
 * ALP-1374 (`INV-ADDPAY-008`): may a request be approved with this party on the
 * beds its hold already has? A night is refused only when the party takes more
 * beds than the lodge counts today, with the hold's own beds in that count, and
 * the extra ones do not fit or another booking holds the whole lodge. A party
 * that does not grow is not a new admission, so somebody overbooked later, or a
 * whole-lodge hold set later, never costs it its beds (ADR-001 owner decisions 1
 * and 5, 13 July 2026).
 *
 * `today` is the capacity engine's own count with nobody proposed: the hold is
 * in it only while it holds beds (`INV-CAP-004`). The caller holds the lodge's
 * capacity lock, so nothing lands between the two counts.
 */
export async function checkBedsForHeldParty(
  tx: Prisma.TransactionClient,
  lodgeId: string,
  held: { id: string },
  party: { checkIn: Date; checkOut: Date; guests: CapacityProposedGuest[] },
) {
  const { checkIn, checkOut, guests } = party;
  const proposed = await checkCapacityForGuestRanges(lodgeId, checkIn, checkOut, guests, held.id, tx);
  if (proposed.available) return { available: true, refusedNights: [] };

  const today = await checkCapacityForGuestRanges(lodgeId, checkIn, checkOut, [], undefined, tx);
  const bedsToday = new Map(today.nightDetails.map((night) => [night.date.getTime(), night.occupiedBeds]));
  const refusedNights = proposed.nightDetails.filter((night) => {
    // Both counts cover the same nights; one missing from today's has no beds to keep.
    const grows = night.occupiedBeds > (bedsToday.get(night.date.getTime()) ?? 0);
    return grows && isCapacityFullNight(night);
  });
  return { available: refusedNights.length === 0, refusedNights };
}

import type { Prisma } from "@prisma/client";

import { checkCapacityForGuestRanges, type CapacityProposedGuest } from "@/lib/capacity";

/**
 * ALP-1374 (`INV-ADDPAY-008`): may a request be approved with this party on the
 * beds its hold already has? A night is refused only when the party takes more
 * beds than the lodge counts today, with the hold's own beds in that count, and
 * they do not fit, or when another booking holds the whole lodge. So somebody
 * overbooked later never costs the hold its own beds, and a bigger party must
 * find room for the extra ones.
 *
 * `today` is the capacity engine's own count with nobody proposed: the hold is
 * in it only while it holds beds (`capacityHoldingBookingFilter`,
 * `INV-CAP-004`). The caller holds the lodge's capacity lock.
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
  const refusedNights = proposed.nightDetails.filter(
    (night) =>
      night.wholeLodgeHeld ||
      (night.availableBeds < 0 && !(night.occupiedBeds <= bedsToday.get(night.date.getTime())!)),
  );
  return { available: refusedNights.length === 0, refusedNights };
}

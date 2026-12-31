import { eachNightKey } from "@/components/edit-booking/stay-nights";

/** A stay as the booking editor types it: `yyyy-mm-dd`, check-out exclusive. */
export type StayDates = { checkIn: string; checkOut: string };

/**
 * One guest's nights, chosen for the stay `chosenFor`, on a stay of `dates`.
 *
 * Nights outside the new dates go. A guest who stayed every night stays every
 * new night; anyone else keeps their gaps and gains nothing. A guest left with
 * no night at all gets every new night, as an ordinary date change gives them
 * (`INV-MOD-005`): the grid never lets a guest hold none.
 */
export function fitGuestNights(nights: string[], chosenFor: StayDates, dates: StayDates): string[] {
  if (dates.checkIn === chosenFor.checkIn && dates.checkOut === chosenFor.checkOut) return nights;
  const stay = eachNightKey(dates.checkIn, dates.checkOut);
  const stayedEveryNight = eachNightKey(chosenFor.checkIn, chosenFor.checkOut).every((night) =>
    nights.includes(night),
  );
  if (stayedEveryNight) return stay;
  const kept = stay.filter((night) => nights.includes(night));
  return kept.length > 0 ? kept : stay;
}

/**
 * The whole party's nights on a stay of `dates`, in the order given (ALP-1311).
 *
 * The server takes a booking's dates from its guests' nights (`INV-MOD-004`),
 * so a typed date that no guest's nights reach would be dropped without a word.
 * Where that would happen, the guests who held the party's first (or last)
 * night cover the new one. Only a date that was changed is covered: a first or
 * last night switched off in the grid stays off.
 */
export function fitPartyNights(party: string[][], chosenFor: StayDates, dates: StayDates): string[][] {
  const fitted = party.map((nights) => fitGuestNights(nights, chosenFor, dates));
  const stay = eachNightKey(dates.checkIn, dates.checkOut);
  const firstNight = stay[0];
  const lastNight = stay.at(-1);
  if (firstNight === undefined || lastNight === undefined) return fitted;
  const held = party.flat().sort();

  const cover = (edgeNight: string, heldEdge: string | undefined, addedNights: string[]) => {
    if (heldEdge === undefined || fitted.some((nights) => nights.includes(edgeNight))) return;
    const toAdd = addedNights.length > 0 ? addedNights : [edgeNight];
    party.forEach((nights, index) => {
      if (!nights.includes(heldEdge)) return;
      fitted[index] = [...new Set([...(fitted[index] ?? []), ...toAdd])].sort();
    });
  };
  if (dates.checkIn !== chosenFor.checkIn) {
    cover(firstNight, held[0], stay.filter((night) => night < chosenFor.checkIn));
  }
  if (dates.checkOut !== chosenFor.checkOut) {
    cover(lastNight, held.at(-1), stay.filter((night) => night >= chosenFor.checkOut));
  }
  return fitted;
}

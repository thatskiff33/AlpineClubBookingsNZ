import { eachNightKey } from "@/components/edit-booking/stay-nights";

/** A stay as the booking editor types it: `yyyy-mm-dd`, check-out exclusive. */
export type StayDates = { checkIn: string; checkOut: string };

/**
 * One guest's nights, chosen for the stay `chosenFor`, on a stay of `dates`.
 *
 * Trim to the new stay before extending the party's occupied ends. If no
 * nights survive, use the whole stay (`INV-MOD-005`): a row cannot be empty.
 */
export function fitGuestNights(nights: string[], chosenFor: StayDates, dates: StayDates): string[] {
  if (dates.checkIn === chosenFor.checkIn && dates.checkOut === chosenFor.checkOut) return nights;
  const stay = eachNightKey(dates.checkIn, dates.checkOut);
  const kept = stay.filter((night) => nights.includes(night));
  return kept.length > 0 ? kept : stay;
}

/**
 * The whole party's nights on a stay of `dates`, in the order given (ALP-1311).
 *
 * The server takes a booking's dates from its guests' nights (`INV-MOD-004`),
 * so a typed date that no guest's nights reach would be dropped without a word.
 * Everyone holding the first or last night of `chosenFor` gains extensions at
 * that end, even with gaps. When shortening into an empty night, those same
 * guests cover it. An end nobody holds stays as it is: someone who left early
 * never gains it, and the editor shows the date the nights will book.
 */
export function fitPartyNights(party: string[][], chosenFor: StayDates, dates: StayDates): string[][] {
  const fitted = party.map((nights) => fitGuestNights(nights, chosenFor, dates));
  const stay = eachNightKey(dates.checkIn, dates.checkOut);
  const firstNight = stay[0];
  const lastNight = stay.at(-1);
  if (firstNight === undefined || lastNight === undefined) return fitted;
  const chosenStay = eachNightKey(chosenFor.checkIn, chosenFor.checkOut);

  const cover = (edgeNight: string, chosenEdge: string | undefined, addedNights: string[]) => {
    if (chosenEdge === undefined) return;
    if (!addedNights.length && fitted.some((nights) => nights.includes(edgeNight))) return;
    const toAdd = addedNights.length > 0 ? addedNights : [edgeNight];
    party.forEach((nights, index) => {
      if (!nights.includes(chosenEdge)) return;
      fitted[index] = [...new Set([...(fitted[index] ?? []), ...toAdd])].sort();
    });
  };
  if (dates.checkIn !== chosenFor.checkIn) {
    cover(firstNight, chosenStay[0], stay.filter((night) => night < chosenFor.checkIn));
  }
  if (dates.checkOut !== chosenFor.checkOut) {
    cover(lastNight, chosenStay.at(-1), stay.filter((night) => night >= chosenFor.checkOut));
  }
  return fitted;
}

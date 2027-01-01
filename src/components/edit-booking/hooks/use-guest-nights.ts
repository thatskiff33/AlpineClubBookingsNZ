"use client";

import { useMemo, useState } from "react";
import {
  fitGuestNights,
  fitPartyNights,
  type StayDates,
} from "@/components/edit-booking/fit-guest-nights";
import { eachNightKey } from "@/components/edit-booking/stay-nights";
import type { BookingData, Guest, NewGuest } from "@/components/edit-booking/types";

/** A guest's stored nights, or every night of their stored dates. */
function storedNights(guest: Guest, booking: StayDates): string[] {
  return guest.nights && guest.nights.length > 0
    ? [...guest.nights].sort()
    : eachNightKey(guest.stayStart ?? booking.checkIn, guest.stayEnd ?? booking.checkOut);
}

/**
 * Each guest's nights in the "Multiple date ranges" grid (#713), on the dates
 * now typed.
 *
 * What is held in state is the nights someone CHOSE and the dates they chose
 * them for; the nights on the typed dates are worked out from those on every
 * render (ALP-1311). A date box reports every date passed through on the way to
 * the one wanted, so trimming the stored nights on each change would lose a gap
 * for good. Only a tick in the grid makes the nights on screen the chosen ones.
 */
export function useGuestNights({
  booking,
  checkIn,
  checkOut,
  removedGuestIds,
  addedGuestEntries,
  setAddedGuests,
}: {
  booking: BookingData;
  checkIn: string;
  checkOut: string;
  removedGuestIds: ReadonlySet<string>;
  /** The added guests as chosen; read them back through `addedGuests`. */
  addedGuestEntries: NewGuest[];
  setAddedGuests: (guests: NewGuest[]) => void;
}) {
  const seed = () => ({
    dates: { checkIn: booking.checkIn, checkOut: booking.checkOut },
    existing: Object.fromEntries(
      booking.guests.map((guest) => [guest.id, storedNights(guest, booking)]),
    ) as Record<string, string[]>,
  });
  const [chosen, setChosen] = useState(seed);

  const { existingGuestNights, addedGuests } = useMemo(() => {
    const dates = { checkIn, checkOut };
    const nightsOf = (guest: Guest) => chosen.existing[guest.id] ?? storedNights(guest, booking);
    const remaining = booking.guests.filter((guest) => !removedGuestIds.has(guest.id));
    // An added guest nobody has ticked a night for stays the whole stay.
    const everyChosenNight = eachNightKey(chosen.dates.checkIn, chosen.dates.checkOut);
    const fitted = fitPartyNights(
      [...remaining.map(nightsOf), ...addedGuestEntries.map((guest) => guest.nights ?? everyChosenNight)],
      chosen.dates,
      dates,
    );
    return {
      existingGuestNights: Object.fromEntries([
        // A removed guest can be put back, so their nights follow the dates too.
        ...booking.guests.map((guest) => [guest.id, fitGuestNights(nightsOf(guest), chosen.dates, dates)]),
        ...remaining.map((guest, index) => [guest.id, fitted[index]]),
      ]) as Record<string, string[]>,
      addedGuests: addedGuestEntries.map((guest, index) =>
        guest.nights ? { ...guest, nights: fitted[remaining.length + index] } : guest,
      ),
    };
  }, [booking, checkIn, checkOut, chosen, removedGuestIds, addedGuestEntries]);

  /** Switch one night on or off; `rowIndex` counts remaining guests, then added ones. */
  function toggleGuestNight(rowIndex: number, nightKey: string) {
    const remaining = booking.guests.filter((guest) => !removedGuestIds.has(guest.id));
    const existingGuest = remaining[rowIndex];
    const addedIndex = rowIndex - remaining.length;
    const current = existingGuest
      ? existingGuestNights[existingGuest.id]
      : (addedGuests[addedIndex]?.nights ?? eachNightKey(checkIn, checkOut));
    if (!current) return;
    const next = current.includes(nightKey)
      ? current.filter((key) => key !== nightKey)
      : [...current, nightKey].sort();
    // A guest always keeps at least one night.
    if (next.length === 0) return;
    setChosen({
      dates: { checkIn, checkOut },
      existing: existingGuest ? { ...existingGuestNights, [existingGuest.id]: next } : existingGuestNights,
    });
    setAddedGuests(
      addedGuests.map((guest, index) => (index === addedIndex ? { ...guest, nights: next } : guest)),
    );
  }

  return {
    /** Every booked guest's nights on the typed dates, by guest id. */
    existingGuestNights,
    /** The added guests, with any nights chosen for them on the typed dates. */
    addedGuests,
    toggleGuestNight,
    /** Back to the nights the booking holds. */
    resetGuestNights: () => setChosen(seed()),
    /** Does this guest's row differ from the nights the booking holds? */
    guestNightsDiffer: (guest: Guest) =>
      existingGuestNights[guest.id]?.join(",") !== storedNights(guest, booking).join(","),
  };
}

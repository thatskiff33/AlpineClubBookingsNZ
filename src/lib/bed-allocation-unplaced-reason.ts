import { collapseNightRuns } from "@/lib/bed-allocation-board-window";

/**
 * Why automatic allocation leaves this guest without a bed, in the officer's
 * words, or `null` when the reason is only a full lodge (`INV-CAP-009`,
 * ALP-1354). One sentence for the board and the booking page.
 *
 * `unplacedNights` is what the screen lists as waiting, so a night just placed by
 * hand is not still explained. `suggestions` may be absent: during a deploy a new
 * page can be served by the old server.
 */
export function noBookingAdultReason(
  bookingGuestId: string,
  unplacedNights: readonly string[],
  suggestions:
    | ReadonlyArray<{ bookingGuestId: string; stayDate: string; reason: string }>
    | undefined,
): string | null {
  const nights = (suggestions ?? [])
    .filter(
      (row) =>
        row.bookingGuestId === bookingGuestId &&
        row.reason === "NO_BOOKING_ADULT" &&
        unplacedNights.includes(row.stayDate),
    )
    .map((row) => row.stayDate);
  if (nights.length === 0) return null;
  const runs = collapseNightRuns(nights).map((run) =>
    run.firstNight === run.lastNight
      ? run.firstNight
      : `${run.firstNight} to ${run.lastNight}`,
  );
  return `No automatic bed: no adult from this booking or its linked booking is staying on ${runs.join(", ")}.`;
}

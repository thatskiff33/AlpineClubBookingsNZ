import { addDaysDateOnly } from "@/lib/date-only";

/**
 * The DERIVED envelope a guest's night set is stored under: `stayStart` is the
 * earliest night and `stayEnd` the morning after the latest (INV-DATE-012), so
 * a sparse stay's gaps sit inside it (INV-DATE-020). The one definition the
 * writers of `BookingGuest.stayStart`/`stayEnd` share (INV-MOD-004).
 *
 * The ends are found by date, never by position. A night list echoed from
 * stored rows arrives in whatever order the database returned them, and reading
 * its first and last elements as the stay's ends wrote a range the
 * `BookingGuest_stayRange_valid` CHECK refuses whenever the rows came back
 * latest first.
 *
 * `null` for no nights: there is no envelope to derive, and the caller owns the
 * fallback (#2800).
 */
export function deriveStayEnvelopeFromNights(
  nights: ReadonlyArray<Date>,
): { stayStart: Date; stayEnd: Date } | null {
  const seed = nights[0];
  if (seed === undefined) return null;
  let earliest = seed;
  let latest = seed;
  for (const night of nights) {
    if (night < earliest) earliest = night;
    if (night > latest) latest = night;
  }
  return { stayStart: earliest, stayEnd: addDaysDateOnly(latest, 1) };
}

/**
 * THE one rule that turns a guest's nights into its stored stay range
 * (`INV-DATE-012`, `INV-SSOT`): the earliest night to the morning after the
 * latest, half-open, the inverse of `expandStayEnvelopeToNightKeys` in
 * `booking-guest-stay-ranges.ts`. The ends are found BY DATE, because stored
 * nights arrive in any order (`INV-MOD-004`): before #5821 an edit took the
 * first and last element as read and could store a range that left a night
 * outside it. `stay-envelope-derivation-census.test.ts` fails an inline copy
 * elsewhere in `src/` in the spellings it knows; it names the one exception,
 * `resolveBookingDateEnvelope`, a union of ranges rather than a night set.
 */
import { dateOnlyInstantOf, requireCalendarDate } from "@/lib/club-time";
import { addDaysDateOnly } from "@/lib/date-only";

/** The envelope of a set of date-only nights; `null` for none (#2800).
 *  Throws on an invalid `Date`: a NaN would poison the sort comparator and
 *  could return an inverted envelope instead of failing. */
export function deriveStayEnvelopeFromNights(
  nights: ReadonlyArray<Date>,
): { stayStart: Date; stayEnd: Date } | null {
  if (nights.some((night) => Number.isNaN(night.getTime()))) {
    throw new Error("deriveStayEnvelopeFromNights: a night is an invalid Date.");
  }
  const sorted = [...nights].sort((a, b) => a.getTime() - b.getTime());
  const [first, last] = [sorted[0], sorted.at(-1)];
  if (first === undefined || last === undefined) return null;
  return { stayStart: first, stayEnd: addDaysDateOnly(last, 1) };
}

/** {@link deriveStayEnvelopeFromNights} for `yyyy-mm-dd` night keys, in any
 *  order and with repeats; `null` for none (#2800). A key that names no real
 *  day (`"2026-02-30"`) throws, through `requireCalendarDate`. */
export function deriveStayEnvelopeFromNightKeys(
  nightKeys: readonly string[],
): { stayStart: Date; stayEnd: Date } | null {
  return deriveStayEnvelopeFromNights(
    nightKeys.map((key) => dateOnlyInstantOf(requireCalendarDate(key))),
  );
}

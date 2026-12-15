/**
 * THE one rule that turns a guest's nights into its stored stay range
 * (`INV-DATE-012`, `INV-SSOT`): the earliest night to the morning after the
 * latest, half-open, the inverse of `expandStayEnvelopeToNightKeys` in
 * `booking-guest-stay-ranges.ts`. The ends are found BY DATE, because stored
 * nights arrive in any order (`INV-MOD-004`): before #5821 an edit took the
 * first and last element as read and could store a range that left a night
 * outside it. `stay-envelope-derivation-census.test.ts` fails an inline copy
 * anywhere else in `src/`.
 */
import { addDaysDateOnly, parseDateOnly } from "@/lib/date-only";

/** The envelope of a set of date-only nights; `null` for none (#2800). */
export function deriveStayEnvelopeFromNights(
  nights: ReadonlyArray<Date>,
): { stayStart: Date; stayEnd: Date } | null {
  const sorted = [...nights].sort((a, b) => a.getTime() - b.getTime());
  const [first, last] = [sorted[0], sorted.at(-1)];
  if (first === undefined || last === undefined) return null;
  return { stayStart: first, stayEnd: addDaysDateOnly(last, 1) };
}

/** {@link deriveStayEnvelopeFromNights} for `yyyy-mm-dd` night keys, in any
 *  order and with repeats; `null` for none (#2800). */
export function deriveStayEnvelopeFromNightKeys(
  nightKeys: readonly string[],
): { stayStart: Date; stayEnd: Date } | null {
  return deriveStayEnvelopeFromNights(nightKeys.map(parseDateOnly));
}

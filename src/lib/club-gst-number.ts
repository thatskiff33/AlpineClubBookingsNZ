/**
 * The club's GST number as text (#5291): the one rule for what may be saved and
 * printed. Client-safe, so the card and the route share it (`INV-SSOT`).
 *
 * It is whatever the club's tax authority issued, so no country's format or
 * check digit is tested here (`INV-CONFIG-001`). The rule keeps the value to
 * one short line of characters the invoice PDF can always draw.
 */
export const CLUB_GST_NUMBER_MAX_LENGTH = 30;

const ALLOWED = /^[A-Za-z0-9 ./-]+$/;
const HAS_DIGIT = /[0-9]/;

export const CLUB_GST_NUMBER_RULE =
  `Use up to ${CLUB_GST_NUMBER_MAX_LENGTH} letters, digits, spaces, dots, dashes or slashes, with at least one digit. Leave it blank to clear it.`;

export type ParsedClubGstNumber = { ok: true; gstNumber: string | null } | { ok: false };

/** Trimmed text to store; blank clears the number (null). */
export function parseClubGstNumber(value: string): ParsedClubGstNumber {
  const gstNumber = value.trim();
  if (gstNumber === "") return { ok: true, gstNumber: null };
  const valid = gstNumber.length <= CLUB_GST_NUMBER_MAX_LENGTH && ALLOWED.test(gstNumber) && HAS_DIGIT.test(gstNumber);
  return valid ? { ok: true, gstNumber } : { ok: false };
}

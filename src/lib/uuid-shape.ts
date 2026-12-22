/**
 * An 8-4-4-4-12 hex identifier (a UUID or a Xero GUID) standing on its own in
 * free text. The redactors read a value with these set aside so an id whose
 * segments happen to be all digits is not mistaken for a phone number (#3535)
 * or a card number (#5969). Global: use it with `replace` or `matchAll`.
 */
export const UUID_SHAPE =
  /(?<![A-Za-z0-9-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9-])/gi;

/** Whether `[start, start + length)` lies wholly inside one UUID-shaped id in `text`. */
function isInsideUuidShape(text: string, start: number, length: number): boolean {
  for (const match of text.matchAll(UUID_SHAPE)) {
    const end = match.index + match[0].length;
    if (start >= match.index && start + length <= end) return true;
  }
  return false;
}

/**
 * Whether a card-number candidate matched at `offset` in `text` is the digit
 * tail of a UUID-shaped id. The card pattern can take one trailing space or
 * hyphen past the digits, so that is left out of the span checked.
 */
export function isDigitRunInsideUuid(text: string, offset: number, candidate: string): boolean {
  return isInsideUuidShape(text, offset, candidate.replace(/[ -]$/, "").length);
}

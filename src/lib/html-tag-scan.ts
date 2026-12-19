/**
 * Whether a piece of text holds an HTML tag. The one definition (INV-SSOT-001),
 * read by the email template check, the booking message check and the audit
 * log's long-HTML redaction. It reads its text once, so a long run of `<a`
 * costs time in step with its length (#5639).
 *
 * This module imports nothing: client components load it through
 * `booking-message-definitions.ts`.
 */

// How an HTML tag opens: `<` or `</`, then a letter from A to Z in either case.
const HTML_TAG_START = /<\/?[a-z]/i;

// A tag start with a `>` anywhere after it. Only the first start needs
// checking: a `>` that closes a later start closes the first one too.
export function containsHtmlTag(value: string): boolean {
  const start = HTML_TAG_START.exec(value);
  return start !== null && value.includes(">", start.index + start[0].length);
}

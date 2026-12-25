/**
 * The spellings of an address: how its at sign is written, and `char`, what
 * every other character of it may be.
 */
const ADDRESS_SPELLINGS = [
  // Email addresses. The local part and the domain exclude `/` and `\` so that
  // a filesystem path is not read as an address. Without that exclusion
  // `node_modules/@sentry/nextjs/dist/index.js` matched — "…/node_modules/"
  // before the @, "sentry/nextjs/dist/index.js" after it — so EVERY server
  // stack trace naming a scoped package was replaced wholesale with
  // "[REDACTED]". A log that reports `stack: "[REDACTED]"` has thrown away the
  // only thing it was written to carry. Real addresses still match: the domain
  // needs a dot before any slash, which a scoped package path never has.
  { atSign: "@", char: String.raw`[^\s@/\\]` },
  // The same address after URL encoding, which is how one arrives inside a
  // query string (`jane%40example.test`). The bare pattern above cannot see it,
  // so an email in a URL survived byte-identical into Sentry.
  { atSign: "%40", char: String.raw`[^\s@/\\%]` },
];

/**
 * What counts as an email address inside a free-text value: the one rule the
 * log and record redactor (`redact-sensitive-json.ts`) and the provider-fixture
 * privacy gate both apply (INV-SSOT). Neither pattern is global, so `.test`
 * keeps no state between calls.
 *
 * An address is looked for only at the start of a run of its characters, which
 * finds the same one: a match from further along is the tail of it. Without the
 * lookbehind, a long run with no address in it is read again from each of its
 * characters, and the time grows with the square of its length.
 */
export const EMAIL_ADDRESS_VALUE_PATTERNS: readonly RegExp[] = ADDRESS_SPELLINGS.map(
  ({ atSign, char }) => new RegExp(`(?<!${char})${char}+${atSign}${char}+\\.${char}+`),
);

/**
 * What every pattern above needs a value to hold, so a value without one can
 * skip them.
 */
export const EMAIL_AT_SIGN = new RegExp(ADDRESS_SPELLINGS.map(({ atSign }) => atSign).join("|"));

/**
 * The addresses that carry a bearer token as a path segment. They can land in
 * webserver, proxy, callbackUrl and observability logs, both as they are and
 * URL-encoded inside a login redirect, so every log goes through
 * `redactTokenPaths` (`src/lib/redact-sensitive-json.ts` calls it).
 */

/**
 * The path in front of every `[token]` page and API route, without its slashes.
 * It may start anywhere in an address, so `pay` covers `/api/pay/<token>` and
 * `join/verify` covers `/group-bookings/join/verify/<token>`.
 * `token-path-redaction.test.ts` fails when a `[token]` directory under
 * `src/app` is missing here, or when `deploy/caddy/log-redaction.caddy`, which
 * has to spell the list out, names a different one.
 */
export const TOKEN_PATH_PREFIXES = [
  "membership-cancellation",
  "chores",
  "nominations",
  "pay",
  // #2780: the per-lodge QR sign carries a 256-bit bearer token, and it is the
  // one token here that a stranger can walk into a building and photograph.
  "lodge-maintenance",
  "family-invite",
  "booking-requests/verify",
  "booking-requests/respond",
  "school-bookings/confirm",
  "join/verify",
] as const;

const PREFIXES = TOKEN_PATH_PREFIXES.join("|");
const TOKEN_PATH_PATTERN = new RegExp(`(/(?:${PREFIXES})/)[A-Za-z0-9_-]+`, "g");
const ENCODED_TOKEN_PATH_PATTERN = new RegExp(
  `(%2F(?:${PREFIXES.replaceAll("/", "%2F")})%2F)[A-Za-z0-9_-]+`,
  "gi"
);

/** `text` with the token in every such path, plain or URL-encoded, replaced. */
export function redactTokenPaths(text: string, replacement: string): string {
  return text
    .replace(TOKEN_PATH_PATTERN, `$1${replacement}`)
    .replace(ENCODED_TOKEN_PATH_PATTERN, `$1${replacement}`);
}

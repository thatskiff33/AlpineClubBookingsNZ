/**
 * The addresses that carry a secret, in their path or their query. One home for
 * the text redactor (`src/lib/redact-sensitive-json.ts`) and for anything that
 * must know before an address is stored. `deploy/caddy/log-redaction.caddy`
 * repeats these for the proxy's logs: change both together.
 */

// Token-bearing paths can land in webserver, proxy, callbackUrl, and
// observability access logs. Redact both literal paths and URL-encoded callback
// paths so opaque action tokens do not leak through login redirects.
// `lodge-maintenance` joins the list with #2780: the per-lodge QR sign carries a
// 256-bit bearer token in the path, and it is the one token here that a stranger
// can walk into a building and photograph, so keeping it out of proxy and Sentry
// logs matters at least as much as for the emailed ones.
export const TOKEN_PATH_PATTERN =
  /(\/(?:membership-cancellation|chores|nominations|pay|lodge-maintenance)\/|\/booking-requests\/(?:verify|respond)\/|\/group-bookings\/join\/verify\/)[A-Za-z0-9_-]+/g;
export const ENCODED_TOKEN_PATH_PATTERN =
  /(%2F(?:membership-cancellation|chores|nominations|pay|lodge-maintenance)%2F|%2Fbooking-requests%2F(?:verify|respond)%2F|%2Fgroup-bookings%2Fjoin%2Fverify%2F)[A-Za-z0-9_-]+/gi;

export const TOKEN_QUERY_VALUE_PATTERN =
  /([?&](?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|payment[_-]?intent[_-]?client[_-]?secret|setup[_-]?intent[_-]?client[_-]?secret|oauth[_-]?state|token|state|code)=)[^&#\s]+/gi;

/**
 * Whether an address carries one of the secrets above, in its path or its query.
 * For a tool that records the page's address itself, where nothing can redact it
 * afterwards (`src/components/sentry-replay-policy.tsx`).
 */
export function urlCarriesToken(url: string): boolean {
  // `search`, not `test`: these patterns are global, and `test` keeps its place.
  return [TOKEN_PATH_PATTERN, ENCODED_TOKEN_PATH_PATTERN, TOKEN_QUERY_VALUE_PATTERN].some(
    (pattern) => url.search(pattern) !== -1,
  );
}

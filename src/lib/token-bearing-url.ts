import { OAUTH_TOKEN_KEYS } from "@/lib/sensitive-json-keys";

/**
 * The addresses that carry a credential, as a path segment or a query
 * parameter. They can land in webserver, proxy, callbackUrl and observability
 * logs, both as they are and URL-encoded inside a login redirect, so every log
 * goes through `redactTokenPaths` and `redactTokenQueries`
 * (`src/lib/redact-sensitive-json.ts` calls them).
 * An address inside an address inside another is encoded twice: the menu links
 * to `/profile?returnTo=%2Fnominations%2F<token>`, and signing in again from
 * there gives `/login?callbackUrl=%2Fprofile%3FreturnTo%3D%252Fnominations%252F<token>`.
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

/**
 * Names that mean a credential anywhere, in an address or in a sentence. `_`
 * stands for `_`, `-` or nothing, and case never matters.
 */
const CREDENTIAL_NAMES = [
  ...OAUTH_TOKEN_KEYS,
  "client_secret",
  "payment_intent_client_secret",
  "setup_intent_client_secret",
  "oauth_state",
  // `/display?previewGrant=<grant>`: the grant alone opens that preview.
  "previewGrant",
  "token",
] as const;

/**
 * The query parameters whose value is a credential. `state` and `code` are ones
 * only there (an OAuth callback): elsewhere they are a booking state or an error
 * code. `token-path-redaction.test.ts` fails when
 * `deploy/caddy/log-redaction.caddy`, which has to spell the list out, names
 * different ones.
 */
export const TOKEN_QUERY_KEYS = [...CREDENTIAL_NAMES, "state", "code"] as const;

/** `names` as a regular expression's alternatives, in every spelling. */
export const nameAlternatives = (names: readonly string[]) => names.join("|").replaceAll("_", "[_-]?");

/** `CREDENTIAL_NAMES` as a regular expression's alternatives. */
export const CREDENTIAL_NAME_ALTERNATIVES = nameAlternatives(CREDENTIAL_NAMES);

const PREFIXES = TOKEN_PATH_PREFIXES.join("|");
/** A slash encoded any number of times: `%2F`, `%252F`, `%25252F`. */
const ENCODED_SLASH = "%(?:25)*2F";
const TOKEN_PATH_PATTERN = new RegExp(`(/(?:${PREFIXES})/)[A-Za-z0-9_-]+`, "g");
const ENCODED_TOKEN_PATH_PATTERN = new RegExp(
  `(${ENCODED_SLASH}(?:${PREFIXES.replaceAll("/", ENCODED_SLASH)})${ENCODED_SLASH})[A-Za-z0-9_-]+`,
  "gi"
);

const QUERY_KEYS = nameAlternatives(TOKEN_QUERY_KEYS);
const TOKEN_QUERY_KEY_PATTERN = new RegExp(`^(?:${QUERY_KEYS})$`, "i");
/**
 * `?`, `&` and `=` may each be URL-encoded any number of times. In an encoded
 * address the value runs to the end of that address, taking any parameter after
 * it: Caddy's expressions have no lookahead, so they cannot stop at `%26` alone,
 * and the two logs should read the same.
 */
const TOKEN_QUERY_PATTERN = new RegExp(
  `((?:[?&]|%(?:25)*(?:3F|26))(?:${QUERY_KEYS})(?:=|%(?:25)*3D))[^&#\\s]+`,
  "gi"
);

/** Whether `key`, already decoded, names a query parameter that holds a credential. */
export function isTokenQueryKey(key: string): boolean {
  return TOKEN_QUERY_KEY_PATTERN.test(key);
}

/** `text` with the credential in every such parameter, plain or URL-encoded at any depth, replaced. */
export function redactTokenQueries(text: string, replacement: string): string {
  return text.replace(TOKEN_QUERY_PATTERN, `$1${replacement}`);
}

/** `text` with the token in every such path, plain or URL-encoded at any depth, replaced. */
export function redactTokenPaths(text: string, replacement: string): string {
  return text
    .replace(TOKEN_PATH_PATTERN, `$1${replacement}`)
    .replace(ENCODED_TOKEN_PATH_PATTERN, `$1${replacement}`);
}

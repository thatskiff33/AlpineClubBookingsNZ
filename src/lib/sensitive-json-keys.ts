// The names of a credential. A key in JSON and a name in a sentence are both read
// from the three lists below. `_` stands for `_`, `-` or nothing, and case never
// matters. `CREDENTIAL_NAMES` (`src/lib/token-bearing-url.ts`) adds the names that
// are a credential in a sentence or an address and not as a key, such as `token`.

/** An OAuth token, which an address may carry too. */
export const OAUTH_TOKEN_KEYS = ["access_token", "refresh_token", "id_token"] as const;

/** Other keys that name one credential. */
export const CREDENTIAL_KEYS = [
  // The AI app connection's internal sign-in header, `x-mcp-principal`
  // (ALP-653). It stands in for the cookie on a loopback call.
  "x_mcp_principal",
  "api_key",
  "stripe_token",
] as const;

/**
 * Parts of a key that make it a credential wherever they stand in it (#2683
 * review). These were the most surprising gap in the list: the exact key
 * "password" never matched `passwordHash`, and `totpSecret` matched nothing at
 * all, so the LOG redactor was strictly weaker than the audit writer — the
 * opposite of what any reader would assume, and reachable (any route body
 * carrying a `passwordHash` key reaches Sentry as `event.request.data`).
 * Fragments, matching `audit.ts`'s `includes("password")` / `includes("secret")`,
 * so a hash, a confirmation field or a TOTP seed cannot be missed on a spelling.
 * The named one-off tokens have no shared fragment; `token` itself is NOT a
 * fragment because it would also blank `tokenCount`/`tokensUsed`, which are
 * operational metrics rather than credentials.
 */
export const CREDENTIAL_KEY_FRAGMENTS = [
  "password",
  "secret",
  "reset_token",
  "verification_token",
  "nomination_token",
  "session_token",
  "auth_token",
] as const;

/** Names from the lists above as `normalizeJsonKey` leaves a key. */
export const normalizedNames = (names: readonly string[]) =>
  names.map((name) => name.replaceAll("_", ""));

/** Exact normalized keys redacted from logs and stored diagnostic payloads. */
export const SENSITIVE_JSON_KEYS = new Set([
  ...normalizedNames([...OAUTH_TOKEN_KEYS, ...CREDENTIAL_KEYS]),
  "authorization",
  "cookie",
  "setcookie",
  "email",
  "phone",
  "phonenumber",
  "mobilephone",
  "paymentmethod",
  "paymentmethodid",
  "charge",
  "chargeid",
  "clientreferenceid",
  // Person fields (#2683). `dateofbirth` is covered by the fragment below;
  // "dob" is the one spelling a fragment cannot reach.
  "dob",
  // Xero's NZBN field, which THIS club uses to carry a member's date of birth
  // (#2859). Before #2859 the app only ever read it, so it never reached a
  // stored payload; the outbound contact writers now SEND it, which would have
  // written a date of birth into `XeroSyncOperation.requestPayload` and left it
  // there. No fragment reaches this spelling and the `dd/mm/yyyy` value has no
  // value-shaped net either, so the key is the only line of defence.
  // EXACT rather than a fragment: the key is always spelled `companyNumber`
  // (Xero's `CompanyNumber` folds to the same thing), and nothing operational
  // is lost — the admin Xero panels have never displayed it.
  "companynumber",
  // Xero's own bare address keys (#2683 review). `Contact.Addresses[]` carries
  // `City`, `Region` and `Country` with no prefix, so the `street`/`postal`
  // fragments that cover this schema's own `streetCity`/`streetRegion` columns
  // never see them. EXACT rather than fragment on purpose: a `region` fragment
  // would also blank `awsRegion` and a `country` fragment `phoneCountryCode`,
  // and an exact match still catches Xero's spelling because keys are
  // case-normalised. The accepted collateral is that a genuinely operational
  // key spelled exactly `region` (e.g. a storage region in a config echo) is
  // redacted in a log; no such value is logged today, and an address region is
  // worth more than a bucket region.
  "city",
  "region",
  "country",
]);

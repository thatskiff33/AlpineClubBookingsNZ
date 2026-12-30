# Authentication

Audience: Developer, Agent.

Prefix defined in this file: **`INV-AUTH`** — how the app decides whether a
sign-in attempt may proceed, without telling anyone which accounts exist,
which passwords it lets a person choose, how long a signed-in session
lasts, and how recently the person must have proved who they are.

Read this file when you are changing password sign-in, the per-account
password throttle, what a refused or throttled sign-in answers, the
per-account limits on password-reset and sign-in-link requests, anything that
keys a limit on an account rather than an internet address, any code that
writes `passwordHash`, the session token's `jwt` callback and
`sessionIssuedAt`, `lastAuthenticatedAt` and `requireRecentAuth`, a
passkey used as a second sign-in step, a passkey used to sign in without a
password, how an authenticator-app code is accepted, how an email builds
or places a single-use link, or what the page an emailed link opens does before
its button is pressed.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused.

The threat, the fallback and the stated limits are in
[`SECURITY.md`](../SECURITY.md#per-account-password-throttle-4609), for
the request limits
[`SECURITY.md`](../SECURITY.md#per-account-email-request-limits-4613), and
[`SECURITY.md`](../SECURITY.md#breached-password-check-4610), for the session
cap [`SECURITY.md`](../SECURITY.md#maximum-session-age-4611); the row
lock is in
[`CONCURRENCY_AND_LOCKING.md`](../CONCURRENCY_AND_LOCKING.md#narrow-row--and-table-lock-protocols).
This file holds only the rules.

## INV-AUTH-001

- **An account is keyed by an HMAC of its normalised sign-in email, never by
  the address.** `loginAccountKey` in
  [`login-throttle.ts`](../../src/lib/login-throttle.ts) is HMAC-SHA256 under
  the auth secret with the domain label `login-throttle:v1:`. The address never
  reaches the `LoginThrottle` table, a log line or an audit row; a store-failure
  log names neither the address nor the key.
- **The key's normaliser is the member lookup's normaliser.**
  `normaliseSignInEmail` is the one helper both use, so the key is never finer
  than the match (`INV-SSOT-002`): every spelling that signs in to an account
  counts against that account.
- Rotating the auth secret changes every key, which resets every count.

## INV-AUTH-002

- **At sign-in, the throttle decides before any Member read, from the key alone.** A
  throttled attempt runs the dummy bcrypt compare and answers
  `LOGIN_THROTTLED` — one error, one code, one message — for every account:
  real, unknown, inactive or deleted. Unknown emails are counted exactly as real
  ones. Throttled real and throttled unknown accounts are therefore identical by
  construction, not by care: the throttled path has no Member to differ on.
- **This is parity of the throttled answer, not of the count's history.** A
  valid sign-in or completed reset on a real account clears its count
  (`INV-AUTH-003`); an unknown email's never is. That difference is a stated
  limit in [`SECURITY.md`](../SECURITY.md#per-account-password-throttle-4609).

## INV-AUTH-003

- **An attempt is claimed under the account's row lock before its password is
  compared.** The claim ensures the `LoginThrottle` row, locks it, reads it,
  decides and counts in one transaction, so parallel guesses queue and a burst
  fired the moment a wait ends admits exactly one. Counting after a failed
  compare instead would let every guess in that burst pass one check.
- **A throttled attempt neither checks the password nor counts.** A correct
  guess during the wait does not succeed.
- **A valid password clears the count, and so does a completed password
  reset** (owner decision on #4609): the reset proves the mailbox.

## INV-AUTH-004

- **The values are a security floor, not a club setting** (`INV-CONFIG-001`
  records why the distinction exists; the owner settled this one on #4454): five
  counted attempts are free, then the next waits 30 seconds, doubling per
  further attempt to a 15-minute ceiling. **An hour with no counted attempt
  resets the count** — the chosen reading of "5 wrong passwords within an hour",
  so failures spaced 59 minutes apart still add up; a fixed hourly window would
  also reset the ceiling every hour.
- **Password sign-in and authenticated current-password checks share the
  budget** (#4640). Change-password uses the authenticated member's stored
  email after session validation; a refused claim answers HTTP 429 with
  `LOGIN_THROTTLED` without comparing the password. Emailed sign-in links, Google, two-factor code
  entry, lodge PIN sign-in and passkey sign-in are unaffected by this per-account count.
  Passkey sign-in uses its own address limiter (`INV-AUTH-016`), not this budget.
  Emailed sign-in links and Google share the Auth.js address limit
  (`INV-AUTH-011`); two-factor code entry and lodge PIN sign-in have their own.
- **A store failure never becomes a sign-in outage.** The claim falls back to a
  bounded per-process count at the budget divided as the auth-sensitive
  limiters divide theirs (#1142).

## INV-AUTH-005

- **Password-reset and sign-in-link requests are also limited per account**
  (#4613), beside each route's per-address limiter: `forgotPasswordAccount`
  and `magicLinkRequestAccount` in
  [`rate-limit.ts`](../../src/lib/rate-limit.ts), counted by
  `checkAccountRequestLimit` in
  [`account-request-limit.ts`](../../src/lib/account-request-limit.ts).
- **The counter key is the `INV-AUTH-001` account key**, under an `account:`
  prefix in the shared `RateLimitCounter` table: no second keying, no new
  store, no address. Without an auth secret the count stays in the process and
  never reaches the table.
- **The limit decides from the key alone, before any Member read** (and, for
  sign-in links, before the module flag), **and a limited request gets the
  accepted answer**: HTTP 200 `{ success: true }` and no email. Unknown emails
  are counted exactly as real ones, so a limited real account and a limited
  unknown email look the same.
- **A store failure never blocks a request.** The count falls back to the
  #1142 per-process budget, as every auth-sensitive limiter's does.

## INV-AUTH-006

- **A password a person chooses is screened against the public breach list
  before it is hashed.** Every place a person chooses a password — change,
  reset and account-setup links, an officer setting a kiosk password, and the
  install seed's two passwords —
  awaits `screenChosenPassword` in
  [`breached-password.ts`](../../src/lib/breached-password.ts) first, and a
  listed password is refused with `PASSWORD_BREACHED`. It is the one helper
  (`INV-SSOT`); sign-in never calls it, and passwords already set are not
  re-checked.
- **Only a five-character prefix of the password's SHA-1 hash leaves the
  server.** The range answer is matched locally. No password, full hash or
  member identifier is sent, and no log line, Sentry span, breadcrumb or event
  carries the prefix (`sentry-privacy-options.ts` filters on the endpoint).
- **It fails open.** No answer within three seconds, a network error, a non-200
  or a malformed body accepts the password and logs only the failure class.
- **The check is a club setting, on by default**
  (`LoginSecuritySetting.breachedPasswordCheck`, `INV-CONFIG-001`). Switched
  off, no request is made.
- **Every `passwordHash` writer is classified**, raw-SQL `INSERT`/`UPDATE`
  literals included. `password-hash-writer-census.test.ts` fails a new writer
  that is neither guarded — a `const` bound to the awaited screen of the same
  unreassigned `const` or parameter it hashes, then `if (!result.ok)`
  returning, before the write in an enclosing block — nor listed as exempt
  with its reason: a generated or deliberately unusable hash (placeholders,
  imports, erasure, the demo seed, SQL fixtures). An exempt writer's value
  must trace to random bytes, the imported unusable-placeholder constant,
  the erased-account sentinel or an inline
  literal; a stored parameter or copied hash, to the screened or generated
  writer its `valueFrom` names. A copy is refused if its object is changed;
  an alias or call that changes the screened object voids a screen. Only the
  local demo seed is untraced.

## INV-AUTH-007

- **Every signed-in session ends at a fixed age counted from sign-in, however
  active it is.** `isSessionPastMaxAge` in
  [`session-max-age.ts`](../../src/lib/session-max-age.ts) is the one rule
  (`INV-SSOT`); its one caller is the `jwt` callback in
  [`auth.ts`](../../src/lib/auth.ts), which every session read passes through.
  At the limit the callback sets `sessionInvalidated`, ending the session as a
  revoked one ends.
- **The decision is recomputed from the sign-in stamp on every read.** The flag
  is saved only when the browser refreshes its session through the session
  endpoint; a bare `auth()` never writes the cookie. So raising the setting, or
  the account becoming the kiosk, re-admits a session past the old limit that
  was never saved as invalidated.
- **The age is measured from `sessionIssuedAt`, never `iat`**, which every
  refresh renews. Only the callback's sign-in branch mints the stamp; no
  refresh, role change or two-factor verification moves it. The rule judges
  the stamp the token arrived with, before the callback back-fills a missing
  one.
- **A token with no readable `sessionIssuedAt` is expired**, never unlimited.
- **The limit is a club setting** (`LoginSecuritySetting.sessionMaxAgeHours`,
  `INV-CONFIG-001`): default 168 hours, accepted 8 to 720. The save route
  refuses a value outside that range; a stored stray value is clamped on read.
  It is read on every refresh, so a change reaches existing sessions on their
  next one. A failed read fails the refresh closed: the session endpoint
  clears the cookie, as for a failed member read; it never extends a session.
- **The lodge kiosk account keeps its own 30 days**, which the club setting
  never shortens or lengthens, judged on the fresh member row
  (`isKioskSessionMember`).

## INV-AUTH-008

- **A session records when the person last proved who they are.**
  `requireRecentAuth` in
  [`require-recent-auth.ts`](../../src/lib/require-recent-auth.ts) is the one
  check (`INV-SSOT`). Listed routes call it (`INV-AUTH-010`). With the
  officer sign-in switch on (#4620) it passes only when `lastAuthenticatedAt`
  is a finite epoch millisecond no older than five minutes; a missing stamp
  fails closed. Rolled back, it passes without reading the session.
- **The five minutes is a security floor, not a club setting.**
- **A password proof writes the stamp only when no authenticator factor is
  still owed.** An email factor is not. An authenticator-app sign-in writes
  it, as does the passkey alone (`INV-AUTH-016`). Enrolment writes no proof time.
  An emailed link, Google, a recovery code and an emailed code do not; none
  clears an existing stamp. The `jwt` callback in
  [`auth.ts`](../../src/lib/auth.ts) decides from server-side facts only,
  including the kind prefixed into the hashed challenge. A reauthentication
  challenge writes it. A `session.update()` payload carrying the time or a
  proof kind is ignored. Each challenge is server-minted, stored as a keyed
  hash and bound to one member; the reauthentication challenge is consumed by
  one status-guarded claim.
- **Changing a factor needs a recent proof with an existing factor**
  (`requireEnrolmentProof`): adding one, removing a passkey, replacing
  recovery codes. An app or passkey holder proves with it
  (`lastFactorProvedAt`). Otherwise an emailed-code sign-in the module asked
  for counts (`lastEmailCodeProvedAt`). A recovery code or password never
  does. Holding no factor, a non-recovery sign-in from the last five minutes
  passes.
- **The confirm dialog accepts an authenticator-app code, a passkey once one
  exists (`INV-AUTH-009`), or the password only when the person has neither.**
  Never an emailed or recovery code. A failed proof counts toward the
  two-factor lockout or the password throttle.
- **The confirm dialog replays the refused request once, body unchanged.**

## INV-AUTH-009

- **A passkey enrols a member without changing `twoFactorEnabled`.** That flag
  still means an authenticator app or an emailed code. `isSecondFactorEnrolled`
  in [`second-factor-enrolment.ts`](../../src/lib/second-factor-enrolment.ts)
  is the only enrolment rule (`INV-SSOT`): true when the flag is on, a passkey
  is stored, or the session already says enrolled.
- **An officer's second factor is an authenticator app or a passkey.**
  `satisfiesOfficerSecondFactor` is true for a stored passkey, or for the flag
  on with method `TOTP`. Email never qualifies. Who must enrol, and the refusal
  to remove their last such factor, are `INV-AUTH-012`.
- **A member holding a factor adds none while their sign-in challenge is
  open** (`signInChallengeEnrolmentBlock`).
- **The relying party comes from `NEXTAUTH_URL`.** The id is its hostname and
  the expected origin is its origin. A missing or unparseable URL throws. No
  host is hardcoded (`INV-CONFIG-001`).
- **Only a discoverable passkey can be added** (#4614). Registration asks for
  `residentKey: "required"`, and a browser reporting `credProps.rk` false is
  refused. An unreported `rk` is accepted: the report is the browser's own,
  so this spares a member an unusable passkey and is not a control.
- **A challenge is single-use and lasts two minutes,** the same duration as a
  two-factor session challenge. The plaintext is stored. The row is claimed
  with `deleteMany` before the signature is checked, and the claim succeeds
  only when one row is deleted.
- **A backwards counter is refused and audited, and the stored counter stays.**
  The library is given counter 0; the shared rule runs only after the
  signature (`INV-AUTH-016`). Zero followed by zero succeeds. A higher
  counter is saved with `updateMany` where the id and the counter still equal
  the verified value; a lost claim is refused and audited.
  Audit metadata is the passkey name or credential id and the two counters,
  never the public key.

## INV-AUTH-010

- **Listed admin routes require a fresh proof first.** The route list and the
  operation list live in
  [`step-up-routes.ts`](../../src/lib/step-up-routes.ts). A handler that
  reaches a listed operation calls `requireRecentAuth` after its authorisation
  guard and before it reads the body. An authorisation failure is never the
  step-up refusal. `OFFICER_SIGN_IN_ENFORCED` is true (#4620) and is the
  one-line rollback. While true a missing stamp fails closed. Set false, the
  check does not read the session, except for the factor reset
  (`INV-AUTH-012`), which asks whenever it is open. Refreshing a Xero token
  (`saveXeroTokens`) is not a listed operation. Typed confirmations stay.

## INV-AUTH-011

- **The Auth.js per-address sign-in limiter exempts only exact `signout` and
  `session` POST actions.** Neither action consumes its counter or is refused
  by it. Match the full parsed path after `/api/auth/`, never a query, header or
  body field. Credential callbacks, magic-link callbacks, provider sign-in
  starts and unknown POST actions count by default. GETs remain uncounted.
- **The budget is `rateLimiters.login` in `rate-limit.ts`: 30 per 15 minutes.**
  Keep counter id `login`, the shared store and its reduced per-process
  fallback. The per-account password throttle remains a separate control.
- **A refusal is a wait, never a bad-password or invalid-link claim.** Return
  HTTP 429 with the standard retry/rate-limit headers and a next-auth-readable
  `url`, carrying `ADDRESS_THROTTLED` as both error and code. The code and
  message live in `login-throttle-policy.ts` (`INV-SSOT`), distinct from
  `LOGIN_THROTTLED`. The message is identical for every account. A refused
  magic-link attempt never reaches token consumption and offers a deliberate
  retry with the token retained only in memory after URL scrubbing.

## INV-AUTH-012

- **The officer requirement is recomputed on every session refresh.**
  `isOfficerTwoFactorRequired` is the only "must enrol" check. It is true only
  when `OFFICER_SIGN_IN_ENFORCED` and the club policy are on, and the member is
  a Full Admin or holds a role requiring it, is not the lodge kiosk, and can
  still sign in. Full Admin stays required whatever a role definition says.
  Not required drops only that role. `twoFactorRequired` is the club-wide
  module, not this rule.
- **Only an authenticator app or a passkey satisfies it**
  (`satisfiesOfficerSecondFactor`, `INV-AUTH-009`); an emailed code does not.
- **Grace starts once, on first exposure, and a reset does not start another.**
  Resetting a required officer closes their grace; a member reset before the
  rule reached them still gets their first. The deadline is a
  club civil date (`INV-DATE`). After it, only the enrolment pages, the
  profile security card, the confirm route (`INV-AUTH-008`) and sign-out stay
  open, and a forced password change enrolment waits for. The release
  constant is on (#4620); rolled back, nobody is required and nothing is
  stamped, not even by a reset.
- **A required officer's app or passkey is owed at every sign-in,** module on
  or off (`signInChallengeOwed`). Only that factor or a recovery code completes
  it; nothing is enrolled while it is owed. The password writes no
  recent-proof stamp (`INV-AUTH-008`).
- **A required officer cannot remove their last satisfying factor.**
  `assertLastFactorRemovable` refuses that delete. Anyone the rule does not
  require can still remove a passkey.
- **A lost factor has a way back** while the club-wide module or the release
  constant is on (`factorResetAvailable`). Another Full Admin resets it after
  their own step-up, never their own. The member is emailed and their
  sessions end. The operator command serves a sole Full Admin. A recovery-code
  sign-in cannot add a factor or replace the codes (`INV-AUTH-008`).

## INV-AUTH-013

- **Password and PIN hashing and verification go through one server-only module**:
  [`password-hashing.ts`](../../src/lib/password-hashing.ts). Its asynchronous
  native bcrypt calls run off the main event loop, including refused sign-ins'
  dummy comparison. Runtime code, operator scripts and seeds never import a
  bcrypt library elsewhere; the password-writer census enforces this boundary.
- **Accounts awaiting a password store the shared precomputed unusable bcrypt
  hash**, never a freshly computed throwaway hash or a non-bcrypt marker.
  `UNUSABLE_PLACEHOLDER_PASSWORD_HASH` is distinct from `DUMMY_PASSWORD_HASH`;
  both encode `PASSWORD_BCRYPT_COST`, as new account passwords do. The cost is
  checked against a real hash by the parity test. A placeholder later granted
  login still spends a full comparison until the screened setup/reset flow
  supplies its real password.
- **Stored bcrypt hashes retain their verification behaviour**, including byte
  truncation and Unicode. PINs keep their separate cost policy; no hash is
  rewritten merely by deploying the module.
- **A password stored below `PASSWORD_BCRYPT_COST` is re-hashed only after it
  is proved**, at password sign-in or step-up, by
  [`password-rehash.ts`](../../src/lib/password-rehash.ts) alone. It runs after
  the password is proved (at sign-in, after the email-verified check) and before
  any second factor. Its write changes only
  `passwordHash` and is guarded on the proved hash, so a password changed
  meanwhile is never overwritten. A refused or failed sign-in never writes.
- **A wrong password against a lower-cost hash spends the shortfall** before
  refusing, so it answers no faster than an unknown email's dummy compare.

## INV-AUTH-014

- **An authenticator-app code is accepted once** (#5610, RFC 6238 section
  5.2). A code is good for its 30-second step and one step either side, so
  `Member.totpLastAcceptedStep` records the step of the last code accepted.
  A code for that step or an earlier one is refused.
- **The claim is one guarded update.** `claimStoredTotpCode` in
  [`two-factor.ts`](../../src/lib/two-factor.ts) matches the code to its
  step, skipping steps already used, then runs one `updateMany` that matches
  only while the stored step is null or lower and the secret is the one read,
  and sets the step. One row updated accepts; anything
  else refuses. Of two requests with the same code, exactly one is accepted.
  No advisory lock and no transaction (`INV-LOCK-001`).
- **Every check of a stored code claims.** Sign-in and the identity re-check
  (`INV-AUTH-008`) both call it, so a code used at one is refused at the
  other. The matcher is unexported; the census allows `otpauth` only in
  `two-factor.ts`.
- **A refused reuse looks like a wrong code**: the same message and status,
  and one try spent (`INV-AUTH-018`).
- **The step belongs to the secret.** Enrolment saves the enrolling code's
  step with the new secret, so that code cannot sign in afterwards; the same
  secret enrolled again keeps the greater step. Every
  write that clears or replaces the secret sets the step too; only the
  data-key re-wrap of the same secret leaves it.
  `two-factor-secret-census.test.ts` enforces this.

## INV-AUTH-015

- **Every single-use or bearer link an email carries is built by
  `buildTokenLink` (or `buildBookingCalendarLink`) in
  [`email-token-links.ts`](../../src/lib/email-token-links.ts), on
  `getAppBaseUrl()`.** No other file joins a token to a route, and no sender
  passes the raw token as template data.
- **`TOKEN_LINK_TEMPLATES` is the one list of those emails**, each with the
  value that holds its link (`{{resetUrl}}`, `{{payUrl}}`…). The registry's
  required tokens, the AI app refusal and the send rules below read it.
  `sendEmail`'s `templateData` accepts a `TokenLink` only for a
  `TOKEN_LINK_TEMPLATES` email, under that row's `link` key, and only when
  the link was built for that row's `route`. A link widened to `string`,
  placed in `html`, or held in a generic type parameter escapes this check.
  The census refuses `TokenLink` constraints except data bags; aliases,
  properties and `typeof` escape it. A value merged from two links passes
  either route's parameter type.
- **Those emails are sent without the Public URL rewrite.** The settings pass
  runs with `rewriteOrigin: false`, so `{{BASE_URL}}` and every address stay on
  `NEXTAUTH_URL`.
- **No template may use `{{token}}`, and a link value must stand alone**: only
  the start or end of the body, a space, a tab or a line break may touch it. The editor refuses
  a save that breaks either.
- **The send path sets aside a saved template whose link is not alone, is
  missing, or uses `{{token}}`,** and sends the code-built message. A body in
  the old default form `{{BASE_URL}}<route>{{token}}` is read as the link value
  first; nothing else is rewritten. The editor marks a set-aside template as not
  being sent.
- **Every one of those emails is in `SENSITIVE_EMAIL_LOG_TEMPLATES`, and its
  link value is a sensitive subject token.**
  `token-email-sender-census.test.ts` enforces this entry. The threat and the
  limits are in
  [`SECURITY.md`](../SECURITY.md#single-use-links-in-email-inv-auth-015).

## INV-AUTH-016

- **A passkey saved on the profile can sign in by itself** (#4614). The button
  on `/login` asks the device for a discoverable passkey. Options
  (`POST /api/auth/passkey/options`) take no email and do not look up a member.
  The challenge is stored for two minutes with a null member. A cross-site
  options or check request (`Sec-Fetch-Site: cross-site`, or an `Origin` other
  than this site) is refused before the limiter.
- **Every refusal before a valid proof is one body,**
  `{"error":"PASSKEY_SIGN_IN_FAILED"}`. That covers a cancelled prompt, an
  unknown key, an expired challenge, a two-factor lockout, and an inactive,
  deleted, login-disabled or kiosk account (`isKioskSessionMember`). An
  unverified email and a forced password change are named only after the
  assertion, as `EMAIL_NOT_VERIFIED` and `PASSWORD_CHANGE_REQUIRED`. A failure
  issues no ticket.
- **The check consumes the null-member challenge, loads the credential, then
  requires user verification.** A user handle, when sent, must be that member's
  id; a missing handle is accepted. The library is given counter 0.
  `webAuthnCounterWentBackwards` is the rule here and for the second step
  (`INV-AUTH-009`): a non-zero counter must strictly increase, and a backwards
  one is recorded only after the signature.
- **The session comes from a one-minute ticket.** Only its hash is stored, and
  the row names the credential that signed. Issuing holds the member row lock.
  A second present deletes nothing.
  Deleting the credential cascades its tickets. Verify does not mint the
  session. Spending it checks that credential. After `refreshSessionToken`,
  kind `PASSKEY` and both verified flags
  are set only while that credential remains. This is the officer challenge
  and starts the five-minute clock (`INV-AUTH-012`, `INV-AUTH-008`), and it
  skips `/login/verify`. Removing that passkey ends the session and an AI app
  connection it approved (`INV-MCP-005`).
- **Options and the check have separate address limiters,** 30 per 15 minutes
  each, not the password budget (`INV-AUTH-004`).

## INV-AUTH-017

- **Opening an emailed link never spends its token** (#5954). This binds the
  email verification (`/verify-email`), email change (`/confirm-email-change`),
  booking request (`/booking-requests/verify/<token>`) and sign-in
  (`/login/magic`) links. Mail scanners and link previews open links and run the
  page's scripts, so no page load, GET or script on load may spend one. Only a
  press of the page's button does.
- **The spending endpoints take POST.** `/api/auth/verify-email` and
  `/api/auth/confirm-email-change` answer a GET by redirecting to their page: no
  database call, nothing taken from the rate limit.
  `/api/booking-requests/verify/<token>` has no GET. The sign-in page calls
  `signIn("magic-link")` from the press.
- **One press, one request.** Each page drops a second press while the first is
  in flight. The server still claims or deletes the token as before; the button
  is not the single-use guard.
- **An answer that says nothing about the link keeps the button.** A 405, a rate
  limit, a server error or a lost connection asks the person to try again and
  never calls the link invalid. The account endpoints' 500 names no
  `redirectTo`; the sign-in page keeps the token in memory. Once the work is
  committed, a later failure is logged and the answer is still success.
- **The token waits in the page's address, so records of it are redacted:**
  Caddy's log filter, and Sentry's events, spans and Replay recordings, which
  are redacted before they are sent. Replay does not run there either, and each
  page renders `NoReferrerMeta`.
- `src/app/__tests__/email-link-click-to-spend.test.tsx` holds the pages and
  `src/lib/__tests__/email-link-token-spend.test.ts` the endpoints. A new
  emailed link that acts belongs in both.
- Stated limit: a scanner that presses buttons can still spend a link.

## INV-AUTH-018

- **Two-factor sign-in counts each try before it checks the code.**
  `checkCodeAsCountedTry` in
  [`two-factor-lockout.ts`](../../src/lib/two-factor-lockout.ts) takes the try
  with one guarded update of the member row, then runs the check. The checks in
  `two-factor.ts` take the `CountedTwoFactorTry` only it makes, so an uncounted
  check does not compile. One check for each try: a used or kept one throws.
- **Every door that takes a code uses it**: sign-in with an authenticator,
  emailed or recovery code, the identity re-check (`INV-AUTH-008`), and
  enrolment by email or with an authenticator app.
- **Five tries, then fifteen minutes.** At most five codes are checked before
  the member is locked. The fifth try
  stores the lock and resets the count in one write, before its code is
  checked. A right code still succeeds on any of the five.
- **A try that finds no room checks nothing.** While a lock is in force it adds
  no count and never extends the lock. A full count with no lock becomes a
  fifteen-minute lock, so nobody stays refused.
- **Only a recorded success clears the count and the lock**:
  `markTwoFactorSessionVerified`, `enrollTwoFactor` or `proveSessionReauth`,
  never the match itself. A check that stops part-way has spent its try.
- **One answer:** the lock message while a lock is in force, otherwise the
  wrong-code answer (`refusedTwoFactorCodeResponse`; the re-check words its
  own).
- **Passkeys are the exception.** An assertion is a signature, not a code that
  can be guessed. A failed one, or a proof the member may not use, is counted
  afterwards by `recordTwoFactorFailure`, in the same count.
- `two-factor-counted-try.realdb.test.ts` proves the count at every door;
  `two-factor-counted-try.test.ts`, one check for each try.

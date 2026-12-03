# Single source of truth

Audience: Developer, Agent.

Prefix defined in this file: **`INV-SSOT`** — a fact is defined once and read
from that one place. What the repository already requires of documentation, and
enforces there with `pnpm run docs:indexcheck`, these rules require of code.

Read this file when you are about to add a constant, helper, formatter, type,
validation rule or configuration value; when you are writing a guard, a census
or a ratchet; or when two places in the tree need the same answer.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

The operational test an agent applies in the moment — search first, route to the
existing one, and prefer making the wrong thing unrepresentable over policing it
— is in [`AGENTS.md`](../../AGENTS.md) → "Change discipline" → "Single source of
truth". It is stated there rather than here because `AGENTS.md` is read on every
task and this file is routed. This file holds the citable rules; that section
holds the habit.

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused.

## INV-SSOT-001

- **One canonical definition per concept.** A constant, helper, formatter, type,
  validation rule or configuration value has exactly one home, which every
  other place imports. If two places need the same fact, move it to one module
  — never copy it.
- **The test is a change, not an appearance.** Similar lines are not a
  violation; two places that must both be edited to change one fact are, and
  the fix is the move, not the second edit.
- **A second FORM of one fact is not a second source of truth — a second
  DEFINITION is.** Callers needing one fact shaped differently get one
  definition with two derivations. A shared helper is the usual remedy, not a
  universal one: one contorted to serve two shapes is the same failure. Ask
  _where is this fact DEFINED_, not _how many functions mention it_.
- **A per-site exclusion list is itself a source of truth**: one list, in the
  module owning the fact it excludes. A shrinking list is a ratchet; publish
  what makes it shrink.
- **Prefer a structural remedy.** A required argument beats a lint rule; one
  exported symbol beats an allowlist; a deleted default parameter beats a
  counted ratchet. Use a guard only when no structural option exists, and say
  which one you rejected and why.
- **An accepted exception lasts only while its reason is alive; retiring one
  needs a measurement, not an argument.** A convergence onto one home changes
  an identity, which is proved rather than reasoned about: pins against the
  separate copies, mutation-verified, come FIRST and pass the convergence
  unchanged (`stable-digest.test.ts`, #3218).
- Recorded homes: `promo-stored-guest-targets.ts` (#3131), `stable-digest.ts`
  (#3218), `hasIssuedPrimaryXeroInvoice` in `booking-payment-state.ts` (#3200:
  a settled booking status AND a payment carrying the invoice id) — no
  bookings API route decides it from `Payment.xeroInvoiceId` (display reads are
  allowlisted, each with a reason),
  the home takes `xeroInvoiceId` as a REQUIRED field, and the set of files
  reaching `applyPaymentAdjustments` is pinned
  (`issued-primary-xero-invoice-one-home.test.ts`).
- **Known exceptions.** The admin promo-codes client reads the guest-scope
  default inline twice (recorded in `promo-guest-scope.ts`, pending
  #2850/#2851). `getPromoTargetBookingGuestIds` repeats the stored-guest
  index-to-id mapping through another key (#3163): two definitions, not two
  FORMS, cross-referenced as mitigation, not a fix. That agent-taken default
  stands until the owner overturns it; unifying them needs no further
  permission than that.
- **No canonical-homes registry** (owner, 26 Aug 2026): a second copy of a
  helper or constant is not caught mechanically and stays on human review,
  narrowed by `INV-SSOT-003` and the review lens in
  [`SUBAGENT_GUIDE.md`](../agents/SUBAGENT_GUIDE.md).

History, measurements and rejected alternatives: #3126 (and #3123, #3131,
#3163, #3218, #3200).

## INV-SSOT-002

- **Both sides of a comparison are produced by the same helper.** Where two
  values are compared, ordered, keyed or matched, one function derives both. Two
  helpers that "agree" are a coincidence maintained by hand.
- Measured, in `src/lib/promo.ts` (#3123): a check-in key projected through a
  timezone was compared against promo-window keys read zone-free. For any club
  behind Greenwich the promotion's first valid day was refused and its excluded
  last day was honoured — two sources of truth for "what day is this", inside
  one `if`.
- This applies to a value and its own encoding as much as to two values: a
  writer and a reader of the same column, a key minted in one place and parsed
  in another, a formatter and the parser that has to accept what it produced.

## INV-SSOT-003

- **An authority-bearing parameter carries no default.** A parameter whose value
  resolves a global, environment or configuration authority must be supplied by
  its caller. Deleting the default is what makes the compiler enumerate the call
  sites instead of leaving them to a census.
- **The mechanically-guarded class is narrower than the rule, deliberately, and
  the gap is stated rather than left to be discovered.** The arm bans a
  parameter, options-object property or destructuring default whose value reads
  a **club presentation authority**: `APP_TIME_ZONE`, `APP_LOCALE`,
  `APP_CURRENCY`, `APP_STRIPE_CURRENCY`, or the `TZ` / `CURRENCY` / `LOCALE`
  environment variables behind them (with their `NEXT_PUBLIC_` twins) in any
  spelling — including a namespace-import or computed member access, and
  including the `= process.env.TZ ?? "…"` and ternary forms, which are what
  somebody reaches for the moment a bare read looks unsafe. It lives in
  `eslint.config.mjs` on `ALWAYS_RESTRICTED_IN_SRC`, so every block picks it up
  including `scripts/` and `prisma/`, and its failure message names this ID.
- **Every name on the list now has a competing persisted source**, which #3563
  changed: the zone is `ClubTimeSettings` (`INV-CONFIG-002`), the currency and
  locale are `ClubFormatSettings` (`INV-CONFIG-006`). `APP_LOCALE` was listed
  _ahead of_ its second source, on the grounds that listing a club-facing
  authority with no live defaults costs nothing and saves a migration; that bet
  paid. **Currency is now single-sourced** (#3567): cards are charged in the
  stored currency, and both former offenders are fixed — the `"nzd"`
  `PaymentRefund.currency` default and `normalizeRefundCurrency`'s fallback.
- **The exclusions are judged, the two kinds of reason are not interchangeable,
  and one of them has now expired.**
  - `APP_CURRENCY` and `APP_STRIPE_CURRENCY` **used to be** excluded on
    **cost**, not kind, and that exclusion carried its own trigger: *the day a
    persisted club-currency setting exists, both names join the list.* #3563
    created `ClubFormatSettings` and paid it in the same change (D5), deleting
    `src/lib/stripe.ts`'s two defaults and making its six call sites state the
    currency. **Read it as the worked example of an exclusion written WITH a
    trigger** — the only kind that does not rot into a hole. The original
    reasoning survives in `eslint.config.mjs` and in
    `ssot-authority-default-guard.test.ts`, whose control inverted.
  - The rest of `process.env.*` is excluded on **measurement**. **Seven** live
    parameter defaults read it: `cron-auth.ts` (`CRON_SECRET`), plus six
    whole-environment injection seams (`admin-cron-health.ts` twice,
    `email-delivery.ts`, `environment-role-declaration.ts`,
    `ignored-email-env.ts`, `xero-config.ts`). All seven are test seams or
    secrets, so a broad ban would have been seven false positives out of seven
    matches — and #3126's own risk note names an over-broad arm as this work's
    one live hazard. One is not perfectly clean: `environment-role-declaration.ts`
    is governed by `INV-CONFIG-003`, under which the database may force the safer
    role — a second source by this file's own definition. Widen the arm only on a
    fresh measurement, recorded here.
- **The arm has two halves: the environment names above, and a NAMED LIST of
  ambient-state resolvers** (#3133). A default that calls a **synchronous
  accessor over a module-level cache with a shipped fallback** is the same defect
  written through a function name — unseeded, it answers with the product default
  and the call site reads as though it stated the fact. The measured instance is
  #3116: a season label defaulting to `getFinancialYearEndMonth()`, a cache no
  outbox worker seeds, put the wrong season on a Xero **invoice line** for a club
  whose financial year does not end in March. **A default supplying ambient
  process-global state breaks this rule whether or not the arm reports it.**
  - The four qualifying clauses, the banned names, and why a named list rather
    than a pattern — most call-valued defaults in this tree are legitimate, and
    the measurement saying so is recorded with the list — live once, in
    `eslint.config.mjs` above `NO_AMBIENT_AUTHORITY_RESOLVER_DEFAULT`. No figure
    is restated here; a number repeated in prose is a number that drifts.
  - A resolver returning the **club's own** answer on every call
    (`await clubTimeZone()`, `await readClubTimeZoneOutsideRequest()`) is not
    this defect and is not on the list.
  - **`getFinancialYearEndMonth` is banned, no longer pending** (#5259). Its
    last default, on `seasonYearOfCalendarDate`, went once every caller passed
    the club's resolved year-end: `clubFinancialYearEndMonth()` inside a
    request, `refreshFinancialYearConfig()` once per run outside one. The pending
    list and its pinned count went with it. The cache is still read **by name**
    where the month cannot be resolved in place — the age-tier season start, the
    hosting reconciler inside its writers' transactions, the admin layout's
    bounded wait — which an arm scoped to defaults does not reach.
- **What no syntactic arm here reaches**, stated plainly rather than left as a
  discovered gap: a default that calls a **club-time** resolver
  (`= await clubTimeZone()`), which returns the club's own answer and is not
  this defect — note this is a narrower statement than
  "resolver calls are fine", which the bullet above refutes; an import alias
  (`import { APP_TIME_ZONE as ZONE }`) or a named local, which a selector cannot
  resolve and which the census closes instead; and a `??` fallback in a function **body**
  (`const tz = opts.tz ?? APP_TIME_ZONE`), which is the same hazard written
  differently and is a known limit, not a permitted shape. The census beside the
  arm is the second instrument, and per `INV-SSOT-004` it is deliberately
  **broader** than the arm — it cannot tell a parameter default from a
  module-level binding; since #3567 deleted the one it found, it expects none. Broader is the safe direction of error for a second instrument.
- Why the guard exists at all when `INV-SSOT-001` prefers the structural remedy:
  the structural remedy IS the fix, and this arm's job is to stop the default
  being written back in once it has been deleted.

## INV-SSOT-004

- **Two instruments that claim independence must measure the same way, or they
  are one instrument and a rubber stamp.** A guard and a census, or a lint arm
  and a contract test, that cross-check each other normalise their input
  identically, and the test says which method both share. Adding the second,
  check what the first normalises and **prefer the broader instrument**:
  over-reporting is visible; a shared blind spot reads as corroboration.
- **Here the hazard is comments**: defects are documented where they were
  removed, so a scanner reading RAW source misfires worst on the cleanest
  files. The record is in `club-time-boundary-guard.test.ts` and the
  stripper's docblock; cite it, not a tally.
- **A population measured by NAME is not the population.** Key a sweep on what
  code DOES, and classify its matches rather than converging every hit.
- **`src/lib/__tests__/support/strip-comments.ts` is the canonical
  `stripComments`. Use it; do not write a second.**
  Test files across the suite, seven test helpers and one CI script import it.
  No count is published (#5199): `ssot-comment-stripper-guard.test.ts` names
  the non-test importers by IMPORT SPECIFIER, not path text, and fails on a
  published count.
- **`ssot/no-local-comment-stripper`** (`eslint.config.mjs`) reports any
  function naming a JavaScript block-comment delimiter or comparing characters
  against a slash and a star — and, at module scope, code naming BOTH block
  delimiters. Its failure message states what it cannot catch; measured
  false-positive classes stay as fixtures. `COMMENT_STRIPPER_ALLOWLIST` is
  permanent, for different concepts (SQL comments, a comment extractor, the
  guard suite's own fixtures — the suite proves the listing silences them);
  `UNCONVERGED_COMMENT_SCANNERS` is a ratchet, kept though empty and pinned at
  zero by equality, so it cannot grow.
- **The module holds five FORMS**, the choice stated once in its docblock, with
  the scanner's known gaps; each form's docblock points there. `stripComments`
  keeps strings; `stripCommentsAndStrings` blanks their contents too;
  `stripCssComments` serves CSS, not allowlist entries; `blankLiterals`
  preserves length; `blankLiteralsWithSpans` also reports the blanked runs,
  only for a caller hunting what blanking removes. A restore policy stays at
  the caller. A claim about a whole list must hold for every entry.
- **Hosting coverage, one home per fact (#3039).**
  `adult-member-hosting-coverage-lock.ts` mints both lock families through one
  blocking and one fail-fast statement (`lockCoverageKeys`,
  `tryLockCoverageKeys`), parameterised only on namespace and decode-failure
  label; `acquireHostingCoverageGroupKey` is the ONLY per-trip key acquisition
  (`adult-member-hosting-coverage-lock.test.ts` censuses its shape and that no
  other site exists); `coverageBookingSetFingerprint` is the one
  plan-versus-verify comparison for every bounded coverage set,
  order-sensitive over one shared `orderBy`; `loadHostingSiblingIds` delegates
  to `loadHostingCoverageSplitSiblingIds`, so `hostingSiblingWhere` has one
  reader; every `CoverageOwnerFacts` read
  spreads `COVERAGE_OWNER_FACTS_BASE_SELECT`; `hosting-fake-booking-store.ts`
  is the one booking double (each suite keeps its `makeStore`);
  `race-db-url.ts` is the one race-database safety guard; suites that still
  restate it are unconverged (#3039 converged its own caller only).

History, measurements and rejected alternatives: #3126 (and #3039, #3132,
#3164, #3180, #3191, #3196).

## INV-SSOT-005

Who owns a booking is answered by `bookingOwner()` in
`src/lib/booking-owner.ts`, nowhere else. #2912 stage 3 (#3368); reasoning in
that module's docblock.

- **One accessor, and a census that keeps it one.** Stage 4 (#3369) makes the
  member link optional, so the owner is no longer certainly a person nor
  certainly present. `booking-owner-census.test.ts` reads `src/` and `scripts/`
  from disk, fails on a direct read, and states its blind spots; the accessor is
  the single exemption.
- **While the column was still required the accessor was the IDENTITY**, which
  is what made a sweep this wide checkable.
- **A comparison against a signed-in actor stays a comparison against a member,
  and keeps failing closed.** An organisation never signs in, so "is this my
  booking?" is correctly "no" for one. The refusal a school liaison meets is a
  product question this programme does not answer (#3369).
- **The credit ledger stays a MEMBER ledger.** A booking with no member has none
  to lock and no balance to read, so stage 4 branches at each member-keyed call
  site rather than passing an empty key, which degenerates to a shared advisory
  key (`INV-LOCK`).
- **Selecting the member WITHOUT the organisation is a defect this census cannot
  see.** The projection needs both relations, so such a query hands a school
  booking's member back as `null`, with no read to find. The compiler catches
  every spelling but an optional chain, which the census enumerates as its third
  family.
- **A `where` filtering THROUGH the relation is not covered either.**
  `member: { is: … }` on a nullable to-one drops every organisation-owned
  booking from a page, its window and its count, with no read and no type error.
  A reviewer's job; no guard claims otherwise.
- **Measure all three site lists by running the census** — one restated by hand
  has already drifted (`INV-SSOT-004`).

## INV-SSOT-006
Every Prisma `startsWith` or `contains` whose operand carries an id or text a
person typed uses `exactPrefix(prefix)` or `exactContains(value)` from
`src/lib/prisma-exact-prefix.ts`, never a bare filter. Case-insensitive searches
use `exactContains(value, "insensitive")`. URL/path reference checks use the
case-sensitive default. #4146, #4165, #4190.

- **Why one helper.** Prisma sends these filters as SQL `LIKE`/`ILIKE` without
  escaping their operands: `_` matches one character, `%` any run, and `\`
  escapes the next character. A recovery-key prefix could take another
  booking's row; a search for `john_smith` could find `johnXsmith`; a URL could
  falsely appear referenced. Both helpers share one escape function.
- **The premise is pinned.** `prisma-exact-prefix.realdb.test.ts` checks literal
  matches and decoys, including case-insensitive searches and all three
  metacharacters. Contrast cases fail if Prisma starts escaping on its own,
  which would double-escape these helpers.
- **A census keeps it one.** `prisma-exact-prefix-census.test.ts` reads `src/`
  and rejects dynamic bare `startsWith:` and `contains:` operands unless an
  allow-list entry explains why the value carries no id or input. It rejects
  shorthand and computed properties and checks for stale exceptions. Bare
  string literals and UPPER_SNAKE constants pass: the census judges spelling,
  not value, so reviewers must check they need no escaping.
- **Visibility uses it too.** Audit category filters use exact helpers even
  for fixed fragments. `audit-legacy-filter-exact-prefix.test.ts` replays known
  actions to prove category and member-timeline compatibility.
- **Scope the query as well where an indexed column allows.** An exact prefix
  still matches a longer id beginning with the same id and delimiter; the
  duplicate-capture lookup also scopes by `bookingId`.

## INV-SSOT-007

An admin page that loads a list or totals on the client has three outcomes:
rows, no rows, and "could not load". The third never renders as either of the
others. A failed read shows the shared `AdminLoadError`
(`src/components/admin/admin-load-error.tsx`) in place of the empty state,
clears the previous query's rows and totals, and offers **Try again**. #4961.

- **One component, one wording.** The alert carries `role="alert"`. Its
  sentence comes from `src/lib/api-error-message.ts` or
  `src/lib/admin-query-error.ts`, the only home of the two fixed fallbacks. A
  page writes no private reader. Neither fallback says what was saved: each
  read re-runs after a write, beside the page's own success message.
- **No fake answers.** Totals are not drawn while the error shows, nor is a
  warning whose absence means "all clear", such as Hut Leaders' unassigned
  nights. A failure after a filter change used to leave the previous search's
  rows under the new filters, which is the same defect.
- **Try again keeps focus.** The button is `aria-disabled`, never `disabled`,
  and the page keeps the error mounted while the retry runs. A successful
  retry hands focus back: to the control if it is still there, else the
  nearest section or region around it, else the main region.
- **A census keeps it one.** `admin-load-error-census.test.ts` fails if a file
  imports the component without being listed, or a listed empty state is no
  longer behind its load-error gate. `admin-list-load-failure.test.tsx` proves
  each page. The census is disk-scanning: run it with `pnpm run test:named`.
- **Not every page is covered yet.** The four pages from #4961 and the paged
  officer queues (#5361) are; others join the census when they adopt the
  component. Its stated limits are in
  [`UX_FLOW_MAP.md`](../UX_FLOW_MAP.md#a-list-or-total-that-fails-to-load-4961).

## INV-SSOT-008

Production modules under `src/` form no static value-import cycle, nothing
imports the retired `@/lib/xero` facade, and nothing under `src/components`
imports from `src/app`. `src/lib/__tests__/module-graph-census.test.ts` holds
all three. #4930.

- **Why a loop is a defect.** Two modules that import each other load in the
  order a page or cron job first reached them, so a module-level read across
  the loop can fail on one entry point and not another. A loop also means
  neither module is the owner of what they share.
- **Break a loop by moving the shared piece down.** Put it in a leaf module
  both sides import (`manual-booking-payment-error.ts`,
  `booking-request-hold.ts`, `xero-supplementary-invoice-enqueue.ts`). A new
  `await import()` added to dodge the census is not a fix; nor is a permanent
  re-export left behind. A temporary one names its removal issue.
- **What counts.** The census reads each file with the TypeScript parser.
  Value imports, bare side-effect imports and `export … from` are edges.
  `import type`, all-`type` specifier lists and `import()` load nothing at
  module evaluation and are not. The facade and route-folder rules count every
  kind, type imports included.
- **The allowlist only shrinks.** `ALLOWED_CYCLES` is empty. An entry names
  its issue and its exact sorted module set, and fails once the cycle is gone.
- **Mutation probes** in the same file prove each rule fails when its defect
  is added back, in every spelling listed above.
- **Blind spots.** Files outside `src/`, test files and `src/test` are not
  walked. A loop through a package, or through `require()`, is not seen. Test
  files get one text scan: none may name the facade in a quoted specifier, so
  a `vi.mock` of it cannot pass vacuously.

## INV-SSOT-009

A `MembershipSubscriptionCharge`'s family-dedup key and display name are built
by `chargeFamilyAxisKey()` / `chargeAxisDisplayName()` in
`src/lib/membership-charge-axis.ts`, nowhere else. `INV-MONEY-046`.

- **Why one accessor.** The charge is billed on exactly one of two mutually
  exclusive axes — `membershipTypeId` or `subscriptionCategoryId` — per the
  `MembershipCharge_type_xor_category` CHECK. A raw template literal built off
  only the type column (`` `${charge.membershipTypeId}:family:${id}` ``)
  typechecks for a category charge too, since `membershipTypeId` is nullable,
  but stringifies to the literal text `"null"` — collapsing every category
  charge for a family onto one dedup key regardless of which category it
  actually is, with no compiler error anywhere in the chain.
- **A census keeps it one.** `membership-charge-axis-census.test.ts` reads
  the billing engine, `subscription-charge-already-paid.ts`, the Xero invoice
  builder and the billing panel from disk (via `stripComments`,
  `INV-SSOT-004`). It fails the build on a hand-built family key or a raw
  axis-column read with no fallback, and fixture tests prove each pattern
  fires.
- **The same accessor pair serves both the closed-family reversal engine
  (#4110) and display.** Folding category charges into the existing
  `billedFamilyTypes`/`resolveClosedFamilyDecision` machinery (rather than a
  second, category-only decision path) depends on both axes producing keys in
  the one shared format — the accessor is what makes that fold possible rather
  than two parallel systems that can't see each other.

## INV-SSOT-010

An admin page's heading is its menu name: the registry label,
`getAdminPage(id).label` from `src/lib/admin-hubs`, which the sidebar and the
command palette already show. A page reads the label rather than restating it.
Contextual help titles are typed by hand and are not covered. A retired page name stays findable as a `keywords` entry on
the page's registry definition, never as a second heading. #4968.

- **A census holds it.** `admin-page-headings.test.ts` parses each registry
  page's file as TSX and reads every `<h1>` and the `title` of a component that
  renders one, following a server wrapper into the components it renders. A
  heading must be a string literal equal to the label or
  `getAdminPage("<id>").label`. Any other expression fails until the page is
  excluded.
- **Its exclusions live with it.** The census lists the pages it skips, each
  with its reason (a club-configured label, a mode-dependent editor title), and
  the pages it compares without case, because #4968 left case out of scope. A
  test fails if any listed id stops being a registry page.
- **Setup does not link to itself.** No Setup hub card opens `/admin/setup`, and
  each Setup sub-hub returns by `adminLink("setup")`.
  `admin-setup-hubs.test.tsx` checks the card arrays in `setup/hub-cards.ts` and
  the rendered page.

## INV-SSOT-011

An officer work queue is defined once, in `ADMIN_WORK_QUEUES`
(`src/lib/admin-work-queues.ts`), and counted once, in `getAdminPendingCounts`
(`src/lib/admin-pending-counts.ts`). The admin dashboard's attention cards and
the sidebar's Needs Attention section render that list and nothing else. #4962.

- **Why one list.** Each surface used to count and link its queues by hand,
  and they drifted: the dashboard missed queues the sidebar showed, and the two
  summed Booking Requests from different terms. An officer could clear the
  dashboard and still have work waiting.
- **Visibility comes from the href.** Both surfaces show a queue only when its
  module is on (`isFeatureHrefVisible`) and the viewer may open its page
  (`canViewAdminHrefWithMatrix`), so no queue carries a second permission
  field to fall out of step with its route.
- **A census keeps it one.** `admin-work-queue-census.test.ts` reads the
  dashboard page and the sidebar from disk and fails on a queue table counted
  directly, a counter helper imported, a count read by name, a hand-wired Needs
  Attention item, or a queue page or deep link built outside the registry. Its
  allow-list names each other dashboard link to a queue page and why.
- **Parity is pinned.** `admin-work-queues.test.tsx` renders both surfaces for
  several viewer roles with every module on and off and expects the same queues
  with the same numbers.
- **A failed count is not zero.** Each counter settles on its own; a failure
  is listed in `unavailable` and both surfaces say so.
- **One read per page.** When a page already reads a queue's rows, it hands the
  count to `getAdminPendingCounts` as `supplied` rather than scanning twice. The
  dashboard does this for uncovered hut-leader nights.

## INV-SSOT-012

The site's own address is read from `NEXTAUTH_URL` in one place,
`configuredAppOrigin()` (`src/config/app-origin.ts`), which returns a bare
http(s) origin or `null`. `getAppBaseUrl()` (`src/lib/app-url.ts`) builds on it
and falls back to localhost. Every server-side link, redirect and callback
address starts from one of the two. #5499.

- **Why.** Thirty-three files read the setting directly, mostly email builders.
  A setting with a trailing slash or a path gave `//` or a stray path in some
  links and not others.
- **Which to call.** `getAppBaseUrl()` where a link must always be built.
  `configuredAppOrigin()` where an unset setting must give no address: a
  provider callback the setup wizard shows, or the bootstrap identity's safe
  default.
- **One validity rule.** The boot check (`runtime-config.ts`) and the setup
  readiness report judge the raw setting with `appOriginOf()`, the rule
  `configuredAppOrigin()` applies, so a setting passes them exactly when links
  get an origin from it. Their tests pin that parity.
- **The guard.** A `no-restricted-syntax` arm on the mandatory set refuses a
  direct read: dotted, bracket, template or destructured, or the name passed to
  a call such as `readEnv("NEXTAUTH_URL")`. The modules exempt from it, each
  with its reason, are `APP_ORIGIN_ENV_READERS` in `eslint.config.mjs`: the
  origin reader, the passkey relying party (`INV-AUTH-009`), the sign-in session
  configuration and the two checks that report the raw setting.
- **The census.** `app-origin-env-read-guard.test.ts` walks `src/`, `scripts/`
  and `prisma/` for the setting read in code, an alias included, and expects
  exactly that list.
- **Out of scope.** What the browser builds from its own address.

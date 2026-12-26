# Operations

Audience: Developer, Agent.

Prefixes defined in this file: **`INV-OPS`** — raw SQL result shapes, raw SQL
construction and row locking, the client/server bundle boundary, production
deployment including the worked windowed column drop, changing what values
already stored in a column mean, what may be used as test input, which money
seams a test may mock (`INV-OPS-015`), and which CI runs a newer merge may
cancel and what a release may tag (`INV-OPS-021`) — and
**`INV-LOCK`** (#2722), the two-tier advisory-lock protocol: which tier a writer
takes, the order it takes them in, and the registration every global site
carries. `INV-LOCK` sits here because advisory locking is the sibling of the row
locking `INV-OPS-001` already governs, and both are read by the same person on
the same day; [`SCHEME.md`](SCHEME.md) §1.2 already reserved the prefix for
exactly this — "this codebase's 'lock' means an advisory row lock", which is why
subscription lockout takes `INV-LOCKOUT` instead. The concrete lock families,
their keys and their composed orders stay in
[`docs/CONCURRENCY_AND_LOCKING.md`](../CONCURRENCY_AND_LOCKING.md), which expands
these rules against real writers rather than restating them.

Read this file when you are writing raw SQL, taking a row lock or an advisory
lock, adding an import to a `"use client"` module, dropping a column, changing
the meaning of a stored value (an audit `category`, a status string) so that the
rows already written no longer match the code, deploying to production,
choosing credentials or data for CI and local validation, mocking a money
seam in a test that asserts money, changing a workflow's `concurrency` block
or what `release:cut` checks before tagging (`INV-OPS-021`), or capping the rows
an admin list route returns (`INV-OPS-020`).

A Prisma `startsWith` is SQL `LIKE` too, and Prisma does not escape it: a
prefix carrying an id or typed text goes through `exactPrefix`
(`INV-SSOT-006`).

`INV-OPS-005` to `INV-OPS-011` are the `FamilyGroupMember.role` column drop,
re-homed here from `membership-lifecycle.md` by #2706: they are migration
policy — Prisma `@ignore` behaviour, what a generated client can emit, the
`old_code_compatible=windowed` ledger row, the `rollback.sql` and the operator
sequence — rather than membership lifecycle. The membership-lifecycle rules they
sat beneath stay where they were.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines were added.

`INV-OPS-012` (#2751) is the exception, because it was written here rather than
moved into the restructure: there is no source text to preserve it against, so it
is corrected and extended like any other prose, in its own reviewable change. See
[`SCHEME.md`](SCHEME.md) §3 — the no-rewording rule governs transcriptions, not
rules first written here. #2765 extended it with the measured-audience half.

## INV-OPS-001

- **Raw SQL never declares its own result shape (#2289).** `$queryRaw<SomeRow[]>`
  is an unchecked CAST: raw SQL returns the *physical* column names while the
  type argument declares whatever the author believed, and nothing verifies the
  two agree — not the compiler (the cast silences it) and not the tests (a mocked
  Prisma returns the author's own wrong belief). Where they disagreed in a live
  deployment every property arrived `undefined`, which is quietly falsy in
  exactly the comparisons that guard money: a promo's total-redemption cap never
  fired (`undefined !== null` true, `n > undefined` false) and FREE_NIGHTS promos
  applied no discount at booking creation (`?? 0`), while the quote path — an
  ordinary mapped Prisma read — showed the member one.

  Two disciplines close it, and both are enforced. **Lock raw, read typed:** a
  raw statement taken for a row lock selects a CONSTANT through `$executeRaw`
  (`SELECT 1 … FOR UPDATE`) and the data is read back through the Prisma model
  under that same lock — one extra round trip, and Prisma owns the mapping so the
  names cannot drift. The two statements are behaviour-identical to one
  `SELECT the-columns … FOR UPDATE` *while the lock matches a row*; where the
  lock key is MUTABLE, the affected-row count `$executeRaw` returns must also be
  checked, because `FOR UPDATE` locks nothing when it matches nothing and the
  follow-up read (READ COMMITTED, fresh snapshot) could otherwise return a row
  nothing holds a lock on. Since #3827 every site keys on an immutable cuid;
  creation resolves `PromoCode.code` to one first.
  **Validate what you cannot model:** a statement Prisma genuinely cannot express
  (only the rate limiter's atomic `CASE … RETURNING` upsert) passes its rows
  through `decodeRawRows` (`src/lib/raw-sql-rows.ts`), which throws naming the
  offending column — and which also records what Postgres really sends on this
  stack, since `COUNT(*)`/`int8` arrive as a **BigInt** (arithmetic on which
  throws) and `numeric`/`decimal` as a **`Prisma.Decimal`**.

  `eslint` `no-restricted-syntax` rules refuse the type argument and a
  `SELECT *` in a raw statement — in either call form, tagged template or
  `Prisma.sql` composition — across non-test code in `src/`, `scripts/` and
  `prisma/`; `src/lib/__tests__/raw-sql-shape-guard.test.ts` scans the same three
  directories, pins the per-file inventory of raw READS, requires at least one
  `decodeRawRows()` call per raw read or a documented opt-out (only the two
  `SELECT 1` connectivity probes), and holds every `FOR UPDATE` to `$executeRaw`
  over a constant. Tests are exempt from both by design. Full protocol in
  `docs/CONCURRENCY_AND_LOCKING.md` -> "Lock raw, read typed".

## INV-LOCK-001

- **The narrow tier is the default; the global key is deliberate (#1881, #2722).**
  Two transaction-scoped advisory tiers serialise booking work. **Tier 1** is a
  scoped key — the per-lodge capacity key, or a per-member, per-date or
  per-subject key — and is what a writer takes whenever its contention domain can
  be named. **Tier 2** is the single global key `pg_advisory_xact_lock(1)`, and a
  writer takes it when it must exclude a counterpart in another scope that no
  narrow key covers. That is booking-status and settlement-money transitions
  (cancel, capture/settle, hold-release, refunds, credit restore, group
  settlement and its reaper); the bed-allocation writers — inventory, placement,
  move, range, explicit auto-allocation, approval and reviewed removal — whose
  rows a lifecycle prune can remove, even though they move no money themselves;
  and the capacity-adjacent writers whose counterpart is one of those, such as
  roster eligibility and requested-room editing. The list is the current
  population, not a closed vocabulary: what makes a site legitimate is naming the
  cross-scope counterpart, which is why every one of them is registered
  (`INV-LOCK-003`) rather than matched against a list. The key is not legacy and
  reaching for it is not itself a defect — reaching for it with no such
  counterpart is, and so is taking a narrow key where one exists.

## INV-LOCK-002

- **A writer that needs both takes Tier 2 first, then Tier 1, and never
  reconstructs the per-lodge key by hand.** Global before per-lodge, everywhere,
  so composing the two can never deadlock; several keys of one family are taken
  in sorted key order for the same reason. The global key is the literal `1`,
  written inline as `` tx.$executeRaw`SELECT pg_advisory_xact_lock(1)` ``. Its one
  helper, `tryAcquireGlobalLock` (#5535), may follow a row lock on two conditions:
  the try never waits, and everything waited for after it succeeds comes after
  `lock(1)` in the order, so nobody holding one of those rows waits for `lock(1)`.
  The per-lodge key is the opposite: it is minted only by `acquireLodgeCapacityLock`
  (`src/lib/lodge-capacity-lock.ts`, re-exported by `capacity.ts`), and
  `hashtextextended` is *called* in no other non-test file under `src/`, so every
  participant provably shares one key instead of an ad-hoc reconstruction that
  could drift from it. Among the bed-allocation writers, member merge is the one
  documented writer that takes the lodge tier and deliberately not the global key
  (#2595) — it runs on a 120s budget. That is an exception to the bed-allocation
  cohort, not a general licence: a writer whose contention domain is genuinely
  scoped takes the narrow tier alone by default (`INV-LOCK-001`) and needs no
  decision at all.
- **Among the adult-member-hosting coverage families, the per-TRIP key comes
  before the per-OWNER key (#3039).** `hosting-coverage-group`, keyed on
  `GroupBooking.id`, is acquired immediately above `hosting-coverage-owner`, so
  the composed order at a booking writer is global → per-lodge → roster-date →
  member-night → member-credit → queue-participant `Member` rows →
  coverage-group → coverage-owner, with every path omitting the tiers it does not
  use. Group first because the trip's membership is what decides WHICH owners the
  reconciliation fan-out will name: the owner set is not known until the trip key
  is held, so taking the owner keys first would take them against a sibling set
  that could still move. The owner key was documented as "always last" before
  this; it is now the second of the last two, and every statement of the old form
  was rewritten rather than left standing, because an ordering claim that no
  longer describes the tree is what makes the next lane compose a new key on the
  wrong side. Both spellings of the trip key are minted only in
  `adult-member-hosting-coverage-lock.ts`, and every acquisition tries it
  fail-fast before taking it blocking — one transaction can legitimately discover
  two trip keys (a booking in one trip whose same-owner dependent sits in
  another), so sorting within a call cannot order keys discovered in two.

  **THE ORDER IS ABOUT A STABLE FAN-OUT; THE FAIL-FAST TRY IS WHAT MAKES THE TIER
  DEADLOCK-FREE, and the two must not be confused.** This rule does NOT say the
  tree never takes the trip key after the owner key, because it does:
  `settleSameOwnerDependentCoverage` holds the owner key and calls
  `inspectSameOwnerDependents`, which evaluates a same-owner dependent booking
  that may sit in a DIFFERENT trip and takes that trip's key. What holds instead
  is stronger and enforceable: **no transaction ever WAITS on a coverage-group
  key.** The try returns immediately, an advisory xact lock cannot be released
  before commit, so the blocking call after a successful try is a re-entrant
  no-op — and a tier nobody waits on cannot join a wait-for cycle whatever order
  it is taken in. Every acquisition in the tree therefore goes through the single
  `acquireHostingCoverageGroupKey` protocol function, and
  `src/lib/__tests__/adult-member-hosting-coverage-lock.test.ts` fails both on a
  second acquisition site and on the deletion of that function's try. Without the
  try there is a real deadlock, and it does not surface as the stable 409:
  PostgreSQL answers `40P01`, which is neither `55P03` nor the retry error, so a
  member sees a raw 500.

## INV-LOCK-003

- **Every Tier-2 call site in non-test `src/` is registered, individually, with
  its own reason (#2722).** `GLOBAL_LOCK_SITE_REGISTRY` in
  `src/lib/__tests__/advisory-lock-guard.test.ts` is where that reason is
  registered and enforced; where a narrative page discusses one of these sites at
  length it must agree with the entry, never contradict it. A site is identified
  by the symbol containing it rather than by its line, so a refactor that moves a
  function carries its reason with it untouched. Two shapes are identified
  differently and deliberately: an App Router handler keys on its method and route
  path, because `POST` is a framework name and the URL is the real identity, and
  where two modules use one private helper name the entry is file-qualified —
  those entries are the ones a file split has to update, and the guard refuses an
  ambiguous entry rather than binding a reason to whichever site it found first.
  The census is closed-world in five directions and each is a CI failure: an
  unregistered Tier-2 site, a registration matching no live site, a registered
  site whose call changed tier, a duplicate or ambiguous entry, and an advisory
  key the scan cannot classify — which fails as Tier 2 rather than being counted
  as scoped. Adding a site
  means classifying the writer and naming the counterpart it excludes — never
  editing a count, which is what coupled approval to file layout before #2722.

- **Caller-held lock exports check their required tiers before reading mutable
  state.** `assertGlobalLockHeld` and `assertLodgeCapacityLockHeld` inspect
  the current backend. Only immutable key discovery may precede a lodge check.
  Member merge retains its lodge-only exception. The lock-held export census
  enforces these entry checks (#4929).

## INV-LOCK-004

- **A read taken while a lock is held goes through the caller's transaction
  client, never the module-level one (#3110).** The policy readers are shaped for
  this in two ways. Three families take a trailing `db` that an in-transaction
  caller MUST supply: `validateMinimumStay` (`booking-policies.ts`),
  `loadAdultMemberHostingPolicy` (`adult-member-hosting-review.ts`), and the
  three cancellation and non-member-hold readers in `cancellation.ts`. Four more
  cannot take one - the subscription-lockout mode, the club timezone, its
  financial year-end (#5604) and (since #3232) its Xero lock dates, an outbound
  HTTPS request with a possible OAuth refresh - and are
  resolved before the transaction opens and passed in as a value instead. A
  transaction-AWARE service is the trap here, and it caught this repository twice:
  code above its `withOptionalTransaction` call READS as "before the transaction"
  and is not, for a caller that supplies one. `modifyBookingBatch` therefore
  REFUSES a caller transaction unless the caller hands it those three answers
  (`prepareBatchModificationForCallerTransaction`), and the Xero lock-date guard is
  split into facts resolved outside and a synchronous decision over the booking row
  - which is also what lets one value cover a second booking the caller only
  discovers under its locks. **Those facts must cover EVERY booking such a caller
  will write, and that is enforced by the type rather than asked for in prose**
  (#3232 fix round): given an enumerated candidate set the resolver short-circuits
  to `not-applicable` when none of them is retroactive, and the decision then
  returns without looking at the booking at all - so a caller-transaction caller
  that enumerated would hand the guard a set that does not contain the booking it
  is about to judge, and a retroactive invoice would be re-dated into a closed
  accounting period with no refusal. The only function that can mint the
  caller-transaction value takes no candidate set, and the value it returns is
  branded so nothing else can construct one. **The AUDIENCE the refusals are worded
  for travels on the facts too**, because one of the two - the captured read
  failure - is worded at resolve time and cannot be re-worded by the decision, so a
  decision function taking its own audience would honour it for one refusal and
  silently ignore it for the other, disclosing the club's Xero connection state to
  a member. Which shape a
  reader gets is decided by whether it is keyed by state the transaction re-reads
  under the lock: if it is, the read must move with that state and the client is
  threaded; if it is not, hoisting it out is both cheaper and safe. The reasoning,
  the writer inventory and the pool-starvation argument live in
  `docs/CONCURRENCY_AND_LOCKING.md` -> the five "Which client reads ..." sections
  and are deliberately not restated here. Pinned by
  `cancellation-policy-client-contract.test.ts`,
  `adult-member-hosting-call-sites.test.ts`,
  `payment-link-expiry-club-zone.test.ts`, and the two minimum-stay call-site
  tests. The first of those is allowlist-free in both directions - it reads the
  transaction spans off the source and separately requires any reader called
  inside a client-taking helper to pass that client on - so a new
  in-transaction call site is a CI failure rather than the next audit's finding.

## INV-LOCK-005

- **Advisory-lock transactions use READ COMMITTED (#4920).** Do not set
  `Serializable` or `RepeatableRead` on a transaction that takes an advisory
  lock, directly or through a helper. Lock, re-read, claim depends on each
  statement seeing commits made while the transaction waited. Snapshot isolation
  fixes the view at the first statement, so a post-lock read can miss a newly
  committed credit, refund or family link. Serializable checks do not rescue
  readers racing READ COMMITTED writers in other tables.
- Keep blocker reads after every applicable lock and retain status-guarded claims.
  The source census `advisory-lock-isolation-census.test.ts` derives lock helpers
  from the shared advisory-lock inventory matcher; its explicit exception list
  is empty. Transactions without advisory locks are outside this restriction.

## INV-LOCK-006

- **A transaction that waits for the global key states the shared lock(1)
  budget and answers contention as retryable (#4933).** Prisma counts the wait
  for `pg_advisory_xact_lock(1)` against an interactive transaction's `timeout`
  (`maxWait` only limits the wait to start it), and its defaults (2 s / 5 s)
  lose to any legitimate holder that runs longer. So a writer that opens such a transaction passes
  `LOCK1_HOLDER_TRANSACTION_BUDGET` (`src/lib/db-transaction.ts`), the one
  definition of the lock(1) holders' budget, and never writes the numbers out.
  Leaving the defaults is a silent choice to lose to every long holder. A writer
  joined to a caller's transaction passes nothing: the opener's budget governs.
  When the budget does run out, Prisma answers P2028 (P2034 for a lost write
  conflict), nothing is committed, and the remedy is "again shortly", not
  "differently". The route therefore answers a 503, with `Retry-After` where the
  caller can retry, and decides that through `isTransactionContention` alone,
  never through a code check of its own; the raw Prisma message stays in the log
  (#1888). The trade-off is pool pressure: a waiter keeps its pooled connection
  while it waits, so a wider budget swaps opaque failures for a fuller pool -
  `docs/CONCURRENCY_AND_LOCKING.md` -> "The lock(1) transaction budget" states
  it against `DEPLOYMENT.md` -> "Connection pool sizing". A writer with a harder
  ceiling of its own, such as a provider delivery timeout, may run tighter and
  says why in an `INV-LOCK-006 exception:` comment inside the options argument.
  `lock1-transaction-budget-census.test.ts` enforces this: it follows every
  lock(1) site that waits (a try does not) out through named helpers to the
  transaction that opens it, and accepts only the constant, a `const` that is
  exactly it, or a reasoned exception
  (`docs/audits/lock1-transaction-budgets.md`). No spread: advisory-lock
  transactions stay on READ COMMITTED (`INV-LOCK-005`).

## INV-OPS-014

- **The statement handed to a raw `Unsafe` call is visibly static at the call
  site (#2686).** `$queryRawUnsafe` and `$executeRawUnsafe` take a plain
  `string`, so Prisma sends exactly what that string says and there is no
  parameter binding left between the value and the database.

  The invariant is stated as a property of the CALL SITE rather than as a list
  of forbidden constructions, and that is deliberate. An enumeration of ways to
  build a string — interpolation, `+`, `.concat()` — is open-ended, and whatever
  is not enumerated passes: measured against the ways this codebase writes the
  same defect, the first version of the guard caught 3 of 13, missing the most
  natural one of all, which is to build the string one statement earlier and
  pass it by name. So: a literal passes, a constant holding a literal passes
  (constant propagation folds it), and anything a reader cannot see the value of
  at the call site is reported, whether or not anyone thought of it.

  Three safe forms remain, and the guard's message names all of them: the tagged
  templates `` $queryRaw`… ${value} …` `` and `` $executeRaw`…` ``, where every
  `${}` becomes a bound parameter; `Prisma.sql` composition; and `Prisma.raw()`
  for an identifier already validated against a fixed allowlist. All three are
  in the must-pass fixtures.

  **Aliasing the method is itself the violation.** `const run =
  prisma.$executeRawUnsafe.bind(prisma)` puts the statement and the call that
  sends it in two different places, and by the time the call reads `run(sql)`
  there is nothing at the call site to review. `acb-unsafe-raw-sql-alias` reports
  the line that creates the alias.

  Enforced by `.semgrep/rules/acb-unsafe-raw-sql.yml` in the
  `Static analysis gate`, with must-fail and must-pass fixtures in
  `.semgrep/tests/` — and `src/lib/__tests__/semgrep-rule-fixtures.test.ts`
  asserts those fixtures exist and cover each rule id both ways, because
  `semgrep --test` exits 0 when a fixture is simply missing. Tests and `e2e/` are
  exempt, for the reason `eslint.config.mjs` gives for exempting them from
  `RAW_SQL_RESTRICTIONS`: a test's raw statement runs against a throwaway
  database the test created. **Two** genuinely static interpolations exist in
  production code — `audit-retention.ts`'s archive DDL, built from the committed
  column manifest, and `booking-envelope-invariants.ts`'s SET CONSTRAINTS, built
  from a committed two-element const array — and each keeps a
  `// nosemgrep: acb-unsafe-raw-sql — <reason>` line, so the exemption is
  reviewed in the diff that adds it rather than configured away in bulk. The
  second of those was invisible to the first version of the guard, which is what
  the widened form found. This rule is about how the string is BUILT;
  `INV-OPS-001` is about what the result is declared to be, and both apply to
  the same call.

  **What adding that `nosemgrep` line does, since this is the rule that tells
  you to add one.** Semgrep marks the result suppressed rather than dropping it,
  and GitHub's SARIF ingest used to file every such result as a code-scanning
  alert no source change could close — so each justified exemption minted
  permanent noise in the Security tab, which is where a real new raw-SQL call
  would then have looked identical to the known-safe ones. Since #2841 the
  `static-analysis` job filters in-source-suppressed results out of what it
  publishes (`scripts/ci/filter-suppressed-sarif.mjs`), so a new justified
  exemption no longer leaves an alert behind. The two that predate that filter
  still need a one-time manual dismissal. Full reasoning:
  [`SECURITY-ATTACK-SURFACE.md`](../SECURITY-ATTACK-SURFACE.md#the-semgrep-pair-which-outranks-the-critical).

## INV-OPS-013

- **A `"use client"` module never reaches server-only code (#2686).**
  Everything a client module pulls in at runtime is compiled into the browser
  bundle, so reaching `@/lib/prisma`, `@/lib/auth`, `@/lib/audit`,
  `@/lib/session`, `@/lib/email`, `@/lib/xero-api-client`, `@/lib/stripe`,
  `@/lib/env`, `@/lib/club-time-zone-env`, `@/lib/environment-role-declaration`,
  `@/lib/environment-role`, `next/headers`, `server-only` or a Node built-in
  from a `"use client"` file ships database access, credential handling,
  filesystem code or an environment answer the browser cannot have to every
  visitor.

  (`@/lib/session` and `@/lib/env` name no file today. They stay listed
  deliberately, so that creating one starts out protected rather than starting
  out invisible.)

  **"Reaches", not "imports", and the two words are enforced by two different
  mechanisms.** A re-export (`export { prisma } from …`, `export * from …`) and
  a dynamic `await import()` / `require()` have exactly the same bundle effect
  as a plain import, and all of them are direct edges. A hop through an
  intermediate module — a client component importing `@/lib/audit`, which
  imports `@/lib/prisma` — has the same effect again and is not visible in any
  single file.

  The fix is to do the work in an API route or a server component and pass the
  RESULT to the client component. A type-only `import type` / `export type` is
  exempt and stays exempt: it is erased before a bundle exists and cannot carry
  anything into it.

  Enforced three ways, and one of them is the bundler (#2850):

  - **direct edges** by `.semgrep/rules/acb-client-server-boundary.yml` in the
    `Static analysis gate`, with must-fail and must-pass fixtures in
    `.semgrep/tests/`;
  - **transitive reach** by
    `src/lib/__tests__/client-server-boundary-census.test.ts`, which walks the
    real import graph from every `"use client"` module and reports the shortest
    path it found. It runs in the required `verify` check, and it carries **no
    allowlist**: the one edge it used to name was removed in #2851 and the
    exemption mechanism went with it, so re-introducing one is a visible design
    change rather than a one-line diff;
  - **the production build itself**, for every module that carries
    `import "server-only"`. Next refuses the whole chain and prints it, which is
    the only one of the three that is not our own regular expression.
    `scripts/ci/server-only-boundary-selftest.mjs` runs last in `verify`: it
    plants a `"use client"` page reaching **both** `@/lib/auth` and
    `@/lib/prisma` and requires the real build to go red **for the boundary
    reason**, attributed to each separately rather than merely to go red. Its
    docblock has the measurements and says why the distinction is load-bearing.

  **Which modules carry the marker, and how the operator CLIs live with it.**
  `server-only` throws at import under plain Node, so for a year the marker
  could not go on the modules that matter most: **fourteen** operator CLI
  entrypoints reach `@/lib/prisma` — `pnpm run setup:check`, the seed,
  `pnpm run config:self-heal`, `pnpm run induction:baseline`, the finance, Xero
  and credit repair tools, and both E2E seeds — and marking it would have
  aborted every one of them at startup with an error message about React that
  names nothing the operator did. A `server-only` edge added for a route's
  benefit had already killed the `E2E multi-lodge` gate exactly that way
  (#3056).

  #2850 closed that rather than living with it. `server-only`'s own `exports`
  map resolves Node's **`react-server` condition** to an empty module, so a
  command started as `tsx --conditions=react-server …` loads a marked module
  cleanly, and every published invocation that reaches one now carries that
  flag. The money-repair and maintenance commands are npm scripts that carry it
  for the operator, which is a requirement rather than a nicety: somebody
  copying a runbook line mid-incident must not meet a confusing import failure.
  `docs/MAINTENANCE.md` names them. **A tool's own `--help` is a published
  invocation too**, and was the last place handing out the bare form.

  `cli-server-only-reach-census.test.ts` (CT-5, #2869) enforces the pairing. It
  walks every CLI root's import graph, sweeps every place a `tsx` entrypoint is
  named — package scripts, `prisma.config.ts`, shell runners, workflows, the
  documentation, and the CLI sources' own usage text — judges each root's
  shebang separately because that one names no entrypoint argument, and fails
  when a command reaching a marked module is published without the condition.

  **#3204 marked the last three, taking the roots from six to nine.**
  `@/lib/club-time-zone-env`, `@/lib/environment-role-declaration` and
  `@/lib/environment-role` had gone without the marker for a year on a reason
  that stopped being true: every copy said a `tsx` entrypoint reaching them
  would abort, and #3186 measured that it would not. Do not reinstate the
  retired excuse anywhere — it is the second time that text outlived the fact it
  stated.

  What #3204 added was the evidence, because these are the modules a
  command-line tool reads its environment through, and what `environment-role*`
  answers is whether the club's REAL members get emailed (`INV-CONFIG-003`);
  getting that wrong is not a build error, it is a mailout from a copy of the
  site. Measured on the tree at the time, counting VALUE edges only because a
  type-only import is erased and cannot abort anything: **ten** CLI and seed
  roots reach at least one of the three, and **every one already reached a
  marked module**, so the set of commands needing the condition did not grow by
  one — 18 of the 38 roots reached one before, and 18 after. `next.config.ts`,
  `instrumentation-client.ts`, `sentry.edge.config.ts` and `prisma.config.ts`
  reach none of the three; `instrumentation.node.ts` reaches all three and
  already reached five marked modules, so the Node server layer was
  demonstrably tolerating markers before the change. There is no middleware.
  That is a static walk, which is what can be known before merging; the
  `Playwright E2E` and `E2E multi-lodge` runs are the rest of the answer and the
  merge waits on them.

  **Two roots are planted by the build proof; nine are held by the retention
  assertion, and that asymmetry is deliberate.** Planting proves NEXT'S RULE is
  on and discriminating — a property of the toolchain, not of any one module,
  and `@/lib/prisma` was chosen as the second precisely because it was the hard
  case. Planting seven more re-proves it seven times while widening the surface
  on which a Turbopack wording change reds a required check with nothing broken.
  What planting buys for a root, the mutation-proven retention assertion in
  `client-server-boundary-census.test.ts` buys for all nine with no build: it
  now strips comments before matching, so it catches a marker COMMENTED OUT as
  well as one deleted. Anchoring alone caught only deletion, which is the gap
  that made this trade worth stating rather than assuming.

  **All nine are ALSO named as forbidden leaves in both source-level guards**,
  and #3204 kept them there rather than retiring the entries: `FORBIDDEN_MODULES`
  in that census, and the `$MOD` alternation in the Semgrep rule. Those two
  answer without a build — one in review on a single file, one in `verify` with
  the shortest import path — and they are the only thing covering a module
  nobody has marked yet. Both are FIXED LEAF LISTS: a module in neither is
  protected by neither, however firmly its own docblock says otherwise. **This
  passage is the one home for that reasoning**; everywhere else points here
  rather than restating it.

  The cost once cited here — "122 test files already carry
  `vi.mock("server-only", …)`" — was **wrong**, and worth recording as wrong:
  `vitest.setup.ts` had stubbed the marker globally for every test file since
  0e278396d (22 Jul 2026), three weeks before that sentence was written. The
  real obstacle was always the CLI invariant above, and its answer was a
  resolution flag rather than a refactor.

  Counting the marked modules:
  `grep -rlE '^import "server-only";$' src/` — 141 at the time of writing. An
  unanchored `grep -rl` over the same directory answers with 18 more, files
  that only NAME the import while explaining this invariant. Nothing asserts
  either number.

  Measured on this tree: **zero** direct imports of any listed module or Node
  built-in from a `"use client"` module and **zero** transitive edges, over a
  client-module set the census's own non-vacuity test proves is not empty; 18 of
  the CLI census's 38 roots reach `server-only`, and every published way of
  running each of them carries the condition.

## INV-OPS-020

- **A row-capped admin list shows its total and reaches every row (#4960).**
  When an admin route answers one page of a list, every screen that reads it
  for that list has a pager that reaches the last row, and an officer queue
  shows the total even on a single page, in the same change that adds the cap.
  A cap with no pager is silent data loss (#297).
- One shape, one pager. A capped route parses `adminListPageQueryFields` and
  answers through `adminListPage`, both in `src/lib/admin-list-page.ts`; a
  screen pages through `useAdminQueuePage` and renders the shared `Pagination` with
  `formatAdminListRange` as its summary. A filter change returns to page 1, a
  page left empty by a decision steps back one, and the page is kept in the URL
  wherever the screen keeps its filter there. A slower read for a page or
  filter the officer has left never replaces the list now shown, and the pager
  stays mounted through a read so keyboard focus survives a page change.
- A work queue's pending filters read oldest first, In progress included
  (`adminQueueCreatedOrder`).
  A deep link (`bookingId=`, `requestId=`) whose record is off the page
  shows it pinned above the list (`fetchOffPageQueueRecord`). The
  policy-exception queue merges two tables, so it counts each and reads each
  only to the end of the page asked for: its total is exact.
- Enforced by `src/lib/__tests__/admin-queue-pagination-census.test.ts`, which
  names this ID: a client file fetching a route in `CAPPED_QUEUE_ROUTES` (new
  capped routes go there) must page through the hook, guard its reads with
  `beginLoad` and render `Pagination` outside its loading branch, or be exempt
  in `NOT_A_QUEUE_LIST`; each route must call `adminListPage` and spread
  `adminListPageQueryFields`. Other lists it walks take range text and URL
  page from `formatAdminListRange`, `parseAdminListPageParam` and
  `setAdminListPageParam`; one outside it keeps its own pager.

## INV-OPS-002

- Production deployment must respect `docs/BLUE_GREEN_MIGRATION_POLICY.md`.

## INV-OPS-012

- **Reclassifying an audit row's `category` in code changes only the rows written
  afterwards, so the pull request that reclassifies either ships the backfill for
  the rows already written or files it as an issue — never neither, and never as
  prose. A backfill that would cross the member-visible boundary in either
  direction needs its own owner decision rather than following this rule
  automatically.** Owner decision of 10 August 2026 on #2751, decision C, in the
  variant #2763 informed; a follow-up that exists only as a sentence in a pull
  request is not a follow-up.

  **Why the code change is never the whole change.** `AuditLog.category` is
  stored on the row at write time and never re-derived at read time, and
  `buildAuditCategoryWhere`'s legacy action-name fallback fires only for rows
  whose category IS NULL — so a row that already carries a category keeps the
  superseded one while it is retained. Moving a writer therefore splits
  that event's history at the release boundary: Admin → Help & system → Audit Log's Category
  filter answers "show me what happened that weekend" for one side of the date
  only, and of the two AI Diagnostics correlation entries involved, the one that
  gained the writer returns the newer half while the one that lost it returns the
  older half. Neither is wrong about what it holds and neither can answer the
  question. #2730 moved 22 bed-allocation writers and produced exactly that;
  #2751's backfill closed it. The population most likely to move next is the
  lodge-gated group left at `admin`, which is why this is a rule rather than a
  note on one issue.

  **What a backfill has to be.** An EXACT literal list of the action names the
  moved sites write, never a prefix or pattern match: a pattern cannot be
  reviewed against the audit-writer census and it sweeps up any action added
  after the migration was written, including one deliberately classified
  somewhere else. `category` is the only column in the `SET` clause —
  `retentionClass` and `expiresAt` are stored columns that were derived from the
  category at write time, and recomputing them from the new value is how a
  rewrite silently re-dates when a row is purged, with no undo on an append-only
  table. Idempotent, because `prisma migrate deploy` runs before cutover and the
  old colour keeps writing the old category until it drains, so the operator has
  to be able to run the statement again. And it records what it moved, with the
  row counts before and after, because a rewrite of an append-only table is
  otherwise invisible to the club whose history it changed.

  **The member-visibility carve-out, which is the half of this rule that is NOT
  automatic.** A backfill crossing the member-visible boundary is a visibility
  decision rather than a tidy-up: rewriting a stored row OUT of a member-visible
  category (`account`, `security`, `booking`, `payment`, `family`,
  `communication`, `privacy` — the reviewed list in
  `MEMBER_VISIBLE_AUDIT_CATEGORIES`) withdraws an entry a member can see about
  their own account today, and rewriting one INTO a member-visible category
  publishes an administrator's action to the member it was about. Neither follows
  from the writer decision, so neither may ride along with it, and neither may be
  taken by a lane: **it is the owner's decision.** #2763 is the worked example —
  the same mechanism as #2751 with the opposite answer, because those rows are
  member-visible and stay untouched. #2751's own rows cleared this because neither
  `admin` nor `lodge` is member-visible, so nothing crossed in either direction.

  **Enforcement is partial, and the boundary is stated rather than implied.** The
  mechanical half exists and is real:
  `src/lib/__tests__/bed-allocation-audit-category-backfill.test.ts` fails when
  the #2751 backfill's literal action list and the writers pinned in
  `REVIEWED_ADMIN_CATEGORIES_2730` stop naming the same events in either
  direction, so adding a 23rd bed-allocation writer without covering its rows
  fails CI by name. **The remedy is a NEW backfill migration or a filed issue,
  not an edit to #2751**: [migration policy](../BLUE_GREEN_MIGRATION_POLICY.md)
  forbids editing committed migrations once applied. Measured on Prisma 7.10.1,
  `prisma migrate deploy` ignores checksum mismatches; `prisma migrate dev`
  demands a destructive reset on every development database that applied it.
  Editing also breaks the audit trail: the file no longer records what ran.
  Extend the literal list only while unreleased and unapplied anywhere.
  Since #5211 every write site has a per-site baseline: the generated ledger
  `scripts/audit/audit-write-sites.ts` records each site's category, sink and
  action, so any reclassification fails `audit-writer-census.test.ts`, naming
  every changed attribute. Sites are matched within their function by sink and
  action; sites sharing both are matched by order, and a reviewed record keyed
  by `#n` must be re-pointed when its key shifts. A GENERAL "did it ship WITH a
  backfill" check is still **not available**: the ledger sees the move, not the
  migration or issue answering for it, and the two `verify` gates that can read
  a pull request parse its BODY, not its diff. So outside #2751's population
  this is a rule a reviewer applies, and the reviewer is the enforcement.

  **The same pull request also states the MEASURED before/after audience, per
  site.** Owner decision of 11 August 2026 on #2765, D3, extending this rule
  rather than adding a second one: recategorisation work carries both halves — the
  backfill answer for the rows already written, and the audience answer for the
  rows written next. Measured means run against every reader that keys on
  `category`, and stated per site rather than per group:
  `MEMBER_VISIBLE_AUDIT_CATEGORIES` and `buildMemberVisibleAuditLogWhere` for the
  member self-timeline; `AUDIT_CATEGORY_CORRELATION_DOMAIN` with
  `AUDIT_CORRELATION_DOMAIN_AREAS` for which AI Diagnostics
  correlation entries can return the row and which admin areas that needs;
  `AUDIT_TIMELINE_CATEGORY_OPTIONS` for which tab of Audit Log surfaces
  it; `FINANCE_AUDIT_CATEGORIES` in
  `src/lib/diagnostics/tools/packs/finance-records.ts` for any move into `payment`
  or `xero` on a `Payment`, `Booking`, `ManualRefundTask` or `MemberSubscription`
  entity, because that is a SIXTH audit-category reader outside the correlation
  pack and its gate is `finance` **alone** — deliberately weaker than the
  correlation entries' `support` + `finance`, per #2377's owner decision that a
  Finance Officer must not need Support & System permission, and pinned in
  `finance-pack.test.ts`; and `classifyAuditRetention` on the site's OWN action,
  since that function
  reads action as well as category and an access-shaped action expires at 24
  months instead of seven years. **The reason this is a rule is that reasoning
  about it has already failed.** #2755's issue text and the brief for its build
  lane both stated that the change moved nobody's readership; measurement on
  #2764 found three deltas, including a widening that appeared in neither. A
  sentence asserting "this changes nobody's readership" is not evidence, and on
  this surface the cost of being wrong is a row published to a member on an
  append-only table. The same measurement is what refused a move on #2765: the
  category the decision named turned out not to exist, and every category that
  reached the intended reader was member-visible (`INV-PRIV-013`). A refusal is
  not the end of the obligation — the question went back to the owner as **#2777**,
  a filed issue with the measurement and the costed alternatives, because a
  carry-forward named in a pull request and nowhere else is the defect #2765 was
  itself opened to fix. #2777 was decided on 11 August 2026; `INV-PRIV-013`
  records the settlement.

## INV-OPS-005

Why the runtime half needed the `@ignore` rather than just deleting the call
sites, recorded because the same trap applies to the next doomed column.
Measured against Prisma 7.9.0 by recording the SQL through a driver adapter:

- A static `@default("MEMBER")` is materialised **client-side** as a bind
  parameter, so the column appeared in the column list of every `INSERT` the
  client emitted — `create`, `upsert`'s insert branch and `createMany` alike —
  **even for a call that set no role and narrowed itself with
  `select: { id: true }`**. Narrowing cannot reach that: it is the write's
  column list, not its projection.
- An unnarrowed `create`/`update`/`upsert`/`delete` names every scalar in its
  implicit `RETURNING`, and an `include:` (or a bare `: true`) on the join table
  names every scalar in its `SELECT`.

`@ignore` closed all of those at once, which is what let the drop be reasoned
about at all. Removing the field outright now does the same thing permanently:
**no call shape on this delegate can emit SQL naming the column**, because the
generated client has no such field to put in a `SELECT`, an `INSERT` column
list, a `RETURNING` or a `WHERE`.

The rule for every retired column follows. An explicit `select` narrows a read
and a write's `RETURNING`, never an `INSERT`'s column list, so it does not make
a drop safe. A contract `DROP COLUMN` is old-code compatible only once a release
that marks the field `@ignore` is the draining colour (#5396 applies this to
`ClubModuleSettings.multiLodge`, `NotificationPreference.bookingWaitlist` and
`BookingRequestSettings.assignSchoolTeachersAsHutLeaders`).

## INV-OPS-006

How that is enforced, measured in the rehearsal rather than asserted, because
the convenient shorthand ("it is a compile error now") is not quite true and the
difference decides how much guard coverage is still owed:

- `where: { role: ... }` **is** a compile error —
  `'role' does not exist in type 'FamilyGroupMemberWhereInput'`;
- `select: { role: true }` and `create({ data: { role } })` **compile cleanly**,
  and are rejected at runtime by the client with `PrismaClientValidationError`
  **before any SQL is emitted**.

So the residual hazard is a 500 on one route, not a Postgres 42703, and it is
unconditional rather than data-dependent — the first invocation of that code
path fails, in any test or dev run. What is gone completely is the *implicit*
hazard the old guard existed for: an `include:` or a bare `: true` naming the
column with no author intent at all. The client cannot name a field the schema
does not declare.

## INV-OPS-007

`src/lib/__tests__/family-group-role-retirement.test.ts` survives the drop in
reduced form. Its delegate, nested-relation and write/read scans were deleted on
the reasoning just above — the implicit hazard is structurally impossible and the
explicit one is loud and unconditional — and `familyGroupMember` came out of
`src/lib/__tests__/doomed-column-select-guard.test.ts`'s
`NARROW_SELECT_MODELS` at the same time. What it still pins is the part the
compiler cannot reach: the **generated client's shape** (the owner-required proof
that the replacement runtime cannot name the dropped column) and **raw SQL**,
where a `$queryRaw` or a psql heredoc naming the column is invisible to
TypeScript. It also ties the schema's field-absence to the committed migration
and to the migration's `windowed` ledger row with its `rollback.sql`.

## INV-OPS-008

Worth recording precisely, because the #2284 close-out is easy to misread: what
#2284 removed was the last **authorisation** reader. **Payload** readers
outlived it and were found by #2520 — every admin family-group response
(`GET`/`POST /api/admin/family-groups` and `GET`/`PUT
/api/admin/family-groups/[id]`) returned a per-member `role`, and
`GET /api/member/onboarding` selected the column explicitly and returned it to
the member-facing onboarding wizard as `groupRole`. None was rendered (the
wizard declared `groupRole` in its type and never used it; the admin pages never
referenced it), so removing them changes no screen — but "the column has no
reader" was not true of the deployed release until PR #2565, and the drop's
safety depends on it being true. A retired audit script
(`scripts/audit-access-role-membership-cleanup.ts`) also still named the column
in raw fixture SQL and a snapshot query; #2520 removed those the same way #2130
removed that script's `AgeTierSetting.xeroContactGroupId` references.

## INV-OPS-009

**How the drop actually shipped, and why the plan changed.** An earlier version
of this text described a deliberately two-step retirement: deploy the runtime
half, wait for it to become the draining colour, then drop the column in a later
release declaring `old_code_compatible=yes`. **The owner superseded that on
3 Aug 2026** (#2520): the physical drop ships now, as part of the Tokoroa
cutover, behind an accepted maintenance window, rather than carrying an obsolete
column through another release. This paragraph replaces the old plan rather than
sitting beside it, because no release ever shipped under it — the "leave it as
declared" convention in `docs/BLUE_GREEN_MIGRATION_POLICY.md` protects the record
of what operators actually deployed under, which this was not.

## INV-OPS-010

What that means concretely, and it is the honest version of the constraint the
old plan was designed to avoid:

- The runtime half was **never deployed on its own**, so the release in
  production when the drop lands is the last tagged one, whose Prisma client
  names the column in ordinary projections, in every insert's column list, **and
  in a `WHERE` clause** — `role: "ADMIN"`, the one-step partner declaration read
  that the member profile page renders. The moment the DROP commits, that release
  fails across the whole family surface.
- So the ledger row is `old_code_compatible=**windowed**`, not `yes`: it says in
  writing that the previous release *will* break, and it carries the full ordered
  maintenance-window plan. `previous_expand_release` names an adjacent migration
  in the same release, because **no truthful value exists**: the runtime half
  shipped no migration of its own, so there is no folder from it to name, and the
  field is single-valued and checked only for non-emptiness. The real precondition
  is written out in the row's `lock_impact_plan` instead. That last part is the
  practice the #2130 contract row (`20260721130000`) established — its own single
  field could not express two expand releases either, so it named one and
  explained both in the plan column — but #2130's field names a *real, already
  deployed* expand release, which this one's cannot.
- The rollback boundary moves back to the **migrate step**, so
  `rollback.sql` ships beside the migration and was rehearsed both ways. It
  restores the column's exact shape (`TEXT NOT NULL DEFAULT 'MEMBER'`) but not
  the per-row labels, which no script can recover; `'MEMBER'` is the documented
  safe compatibility value. The operator sequence, the four pre-migration checks
  and the rollback-boundary rules are in
  `docs/PRODUCTION_UPGRADE_RUNBOOK.md` → "Windowed migration deploy sequence"
  → §2.4.1.

## INV-OPS-011

The stored values were **meaningless rather than frozen** for the whole interval
between #2284 and the drop: nothing read them, and every row inserted after the
runtime half took `'MEMBER'` from the database default because the client had
stopped naming the column. That is why destroying them costs nothing
behaviourally.

## INV-OPS-003

- Public CI and local validation must use test/demo credentials or placeholders.

## INV-OPS-004

- Production data, production backups, live provider accounts, and live webhooks
  are not valid exploratory test inputs.

## INV-OPS-015

- **A test never mocks a named money seam away while asserting a money figure
  that seam decides.** The seams, and the figures each decides, are listed once:
  `MONEY_SEAMS` in `src/lib/__tests__/money-seam-mock-census.test.ts`. A suite may
  stub a seam to isolate something else, but then asserts none of its money; the
  fix for an offender is to unmock the seam or move the assertion to a suite where
  it runs, never an allowlist.
- Every seam also runs unmocked in at least one suite that asserts its money. For
  the supersede pair that is `superseded-additional-ask-integration.test.ts`:
  mint, supersede and resulting ask over one ledger.
- Why: #3340 under-charged two members $135 because every suite that touched
  `queueSupersededAdditionalIntentCancellations` mocked it, so the ask sizing and
  the retirement never ran together (#486 → #543 → #3340; process record #3341).
- It sits under `INV-OPS` rather than `INV-SSOT` because it governs what a test
  may stand in for — the family of `INV-OPS-003`/`004` on test inputs — not
  where a fact is defined.
- Enforced by that census, which fails naming this ID. Its limits are in its
  docblock — chiefly that stubbing the seam's own collaborators (a ledger read
  answering `[]`) leaves the seam "real" and inert, which is why the witness
  suite exists.

## INV-OPS-016

Every immutable member-money relation in `MEMBER_MONEY_RELATIONS` gives the
application role INSERT and SELECT only. It holds no ownership, mutation,
TRUNCATE, TRIGGER or REFERENCES privilege on those tables, including through
PUBLIC, role membership, a writable view or a SECURITY DEFINER escape. The
migration role owns the objects; audit retention gains no money-table rights.
Row mutation and statement-level TRUNCATE triggers additionally refuse accidental
operator changes. Deliberate operator repairs remain a separate controlled task.

Default privileges give a new table broader rights, so the migration that
creates the journal narrows its own tables for every non-owner grantee, naming
no role; re-running `db:provision-roles --apply` is the repair if anything
widens them. Merging a migration is not evidence of restricted effective grants:
the blue/green deploy check refuses an append-only table the application could
change beyond INSERT. `member-money:verify` checks batch integrity, mandatory
event links, the exact definitions of the enforcement functions (with their
settings), constraints, triggers and unique indexes (each validated, enabled or
valid), no unpinned or disabled trigger, and effective application table
privileges in a read-only snapshot. For a superuser or owner role the per-role
grant check is not applicable; the check that no grantee but the owner, PUBLIC
included, holds a right that changes a row always runs. It does not prove
historical parity, writer-cohort coverage or accounting policy; those activate
in later milestones.

## INV-OPS-017

Third-party container images run by deployment scripts or workflows carry a
full `@sha256:` digest. A floating tag alone is insufficient. First-party
images built locally or tagged by commit SHA are explicit exceptions.

`scripts/ci/check-image-pins.mjs` enforces workflow service and job containers,
image environment values, and Docker runs in workflows, the production deploy,
the backup drill and CI shell scripts. Unsupported checked shapes fail closed.
Variable references are checked at their definitions; computed sources must be
explicitly recognised. The deploy's Caddy helpers read the Compose service image
and refuse an unresolved or unpinned reference. CI PostgreSQL copies are tied
to Compose by `deployment-image-contracts.test.ts`.

Workflow and shell image digests need manual refresh where Dependabot cannot
update them; see [the refresh procedure](../MAINTENANCE.md#refreshing-container-image-digests).

## INV-OPS-018

First Bootstrap sets `DATA_ENCRYPTION_KEYS` before the app first starts. It runs
the first migrations as the operator, provisions least-privilege database roles,
then sets the application user, migration user and audit-retention URL together
before starting web slots and the cron leader. No credential is saved before
these steps. Existing deployments retain their compatibility defaults and use
the separate switch-over and key-rollout runbooks in
[`DEPLOYMENT.md`](../../DEPLOYMENT.md#first-bootstrap). The database-role readiness
check reads server privileges, including superuser membership and a superuser
login narrowed by `SET ROLE`, and only warns; it never blocks an existing
installation.

## INV-OPS-019

- **The production deploy refuses a commit that is not a published release.**
  `scripts/run-production-blue-green-deploy.sh`, in deploy and image-build mode,
  passes only when an annotated `vX.Y.Z` tag on `origin` points at the resolved
  commit: asked with `git ls-remote`, matched on the peeled line, so a
  lightweight tag, a tag only the host holds and a tag on another commit all
  fail. An unreachable `origin` refuses too, because a local tag is what it
  distrusts. It runs before any image, workspace or migration.
- The only way past is `ALLOW_UNTAGGED_DEPLOY_COMMIT` with a non-empty
  `UNTAGGED_DEPLOY_COMMIT_REASON`, printed in the deploy log; the flag alone is
  refused. Staging deploys of `main` and forks that do not tag use it.
- "Release tag" has one spelling per language, the same pattern as
  `RELEASE_TAG` in `scripts/release/release-version.mjs` (re-exported by
  `cut-release.mjs`); a test runs both over the same names.
- Adopter install steps (`docs/IMPLEMENTATION_GUIDE.md` §1, `DEPLOYMENT.md`
  "First Bootstrap") check out the latest release tag straight after cloning.
- Why: #4465 made "every production deploy is a tagged release" a written rule
  with no enforcement, and no release was cut for four months (#4978).
- Enforced by `deploy-release-tag-guard-script-contract.test.ts`, which runs
  the guard against a scratch origin.

## INV-OPS-021

A newer push to `main` cancels `main`'s running and queued runs of `ci.yml`,
`e2e.yml`, `money-coverage.yml` and `docs-link-check.yml`, except a release
merge's. Ordinary `main` pushes share one concurrency group per workflow with
`cancel-in-progress` true, so an intermediate merge may get no CI result and
no published images. A release merge (its head commit message names a
`release/v` branch) gets its own group and never cancels, so it always runs to
the end and publishes. Pushes to `epic/**` keep a group per commit and never
cancel; pull-request runs keep one group per ref and cancel superseded runs.
All four workflows use identical expressions.

The push-only gates (doc index, file-size ratchet, migration-safety ledger)
judge a push to `main` from the last judged `main` commit: the head of the
newest earlier finished `ci.yml` push run on `main`, for an ancestor of HEAD,
whose gate steps ran, so a merge whose run was cancelled is judged with the next.
It fails closed when no such run exists or GitHub cannot say.

`release:cut publish` tags only a commit whose `ci.yml` push run on `main`
published (its `Publish GHCR images` job succeeded), asking GitHub about the
commit it would tag (on a resume, the tagged commit) and otherwise refusing
before tagging. Without `--commit` it tags `origin/main`. Untagged cancelled
non-release runs have no images: re-run or tag the newest same-version
release merge.

- Why: owner decision, 29 Nov 2026: only the newest merge and release merges
  run to the end, superseding #5356's queued-only rule (22 Nov 2026), which
  replaced #4989's. A cancelled run publishes no images and judges nothing,
  hence the last-judged base and the release check.
- Enforced by `scripts/ci/main-push-superseded-runs.test.ts`,
  `scripts/ci/resolve-main-push-base.test.ts` and the `requirePublishedImages`
  cases in `scripts/release/cut-release.test.mjs`.

## INV-OPS-022

A Docker-only install can create its first admin with Docker alone, and the
commands that do it are the ones CI runs. `DEPLOYMENT.md` "First Bootstrap"
gives the seed as one plain line, `docker compose run --rm seed`, after the
database roles are provisioned and switched on in `.env` and before the web
slots start. The `seed` service runs on the builder image, the same image and
build as `migrate`, because the runner image holds no source. It sits behind a
profile, so `docker compose up` never starts it and an upgrade never runs it.
It connects as the application role with a bounded pool counted in the
connection budget, and reads the `SEED_` secrets from `.env` through
`environment:` only, never as a build argument or on the command line.

Every operator doc that tells somebody how to seed a Compose install names that
service; none runs the seed in the app container (`exec app`), whose image
cannot run it. The setup checklist names the Docker and developer commands from
`src/lib/seed-commands.ts`. `.env.example` is copied by the first step, so no
line gives Compose an empty value followed by a comment: Compose reads the
comment as the value.

- Why: #4977. "First Bootstrap" had lost its seed step, three docs gave an
  `exec app` command that fails in the runner image, and CI seeded from the
  host, so no check ran what an operator is told to run.
- Enforced by `scripts/ci/first-install-smoke.mjs`, which reads the steps out of
  `DEPLOYMENT.md` and runs them on an empty database in the
  `docker-image-security` job. A missing `SEED_ADMIN_EMAIL` must fail with
  nothing written; a second run must change no seeded value (bar the built-in
  displays' `updatedAt`, refreshed from code by design). Also enforced by
  `first-install-seed-contract.test.ts`.

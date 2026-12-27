# Contributing

AlpineClubBookingsNZ is a production-shaped reference implementation for a club booking,
membership, payment, and finance platform. Contributions should keep the app
safe for real operational use while remaining understandable for public readers.

This page is the canonical contribution process — setup, standards, and how to
get a change reviewed and merged. For the wider map of what to read *before*
changing a given area, start at
[`docs/contributors/README.md`](docs/contributors/README.md), the contributor
index: it names the agent contract, the invariants, the architecture and the
per-area technical references, and it links back here rather than restating any
of this.

Adopting the platform for a club rather than changing it? That is a different
path: [`docs/adopters/README.md`](docs/adopters/README.md).

## Local Setup

These commands assume Node 24, pnpm 11 (see "Package manager: pnpm" below) and
PostgreSQL reachable at `DATABASE_URL`. For a Docker-only boot, use the staging
Compose path in `README.md`.

```bash
pnpm install --frozen-lockfile
pnpm exec prisma generate
cp .env.example .env
cp config/club.example.json config/club.json
# start or point DATABASE_URL at your local PostgreSQL before migration
pnpm run db:migrate
SEED_ADMIN_EMAIL=admin@example.org \
SEED_ADMIN_PASSWORD=replace-with-a-local-password \
  pnpm run db:seed
```

Use test or demo credentials for external services. Do not connect local work to
live Stripe, Xero, SES, Sentry, or production database resources unless you own
that deployment and have a written change plan. `CONFIGURATION.md` documents
the full environment and club config contract.

## Package manager: pnpm

Audience: Developer, Agent.

This repository installs its dependencies with pnpm, not npm (owner decision on
#3673). The reason is disk: every agent lane works in its own git worktree, and
npm put a full copy of the dependencies (about 1 GB) in each one. pnpm keeps one
shared content-addressable store per machine and hard-links packages into each
worktree's `node_modules`, so a new worktree costs little space and installs
mostly by linking.

**Getting it.** Once per machine, with Node 24 active: `npm install -g pnpm@11`
(or `corepack enable pnpm`). pnpm then switches itself to the exact version
pinned in `package.json` `packageManager`.

**The commands.** Older issues, PRs and changelog entries still show the npm
spelling; translate it like this:

| npm (before #3673) | pnpm (now) |
| --- | --- |
| `npm ci` | `pnpm install --frozen-lockfile` |
| `npm install` | `pnpm install` |
| `npm install <pkg>` / `npm install -D <pkg>` | `pnpm add <pkg>` / `pnpm add -D <pkg>` |
| `npm run <script>`, `npm test` | `pnpm run <script>`, `pnpm test` |
| `npm run <script> -- <args>`, `npm test -- <args>` | `pnpm run <script> <args>`, `pnpm test <args>` |
| `npm run <script> -- -- <args>` (the old PowerShell-portable form) | `pnpm run <script> <args>` |
| `npx <local tool>` (`prisma`, `tsx`, `vitest`, `playwright`, `knip`) | `pnpm exec <tool>` |
| `npx -y <pkg>@<version>` (a one-off download) | `pnpm dlx <pkg>@<version>` |
| `npm rebuild <pkg>` | `pnpm rebuild <pkg>` |
| `npm audit --audit-level=high` | `pnpm audit --audit-level=high` (reads `pnpm-lock.yaml`; no install) |

pnpm hands every option after the script name to the script, so no `--`
separator is needed, in PowerShell or Git Bash.

**npm refuses to install here, on purpose.** `.npmrc` sets `engine-strict=true`
and `package.json` `engines.npm` is a value no npm version satisfies, so
`npm install` or `npm ci` typed out of habit stops with an error before it
writes a `package-lock.json` or a `node_modules` tree (measured on npm 11.16:
`npm install` fails first on the `catalog:` dependencies with
`EUNSUPPORTEDPROTOCOL`, `npm ci` on the missing npm lockfile, and `EBADENGINE` is
the backstop behind both). `package-lock.json` is
git-ignored and CI fails a branch that carries one; `pnpm-lock.yaml` is the only
lockfile. `npm run` and `npx` may still happen to work, but they are not the
supported spelling. Agents may not use `npx` or `pnpm dlx`: the agent-rule
hooks in `.claude/settings.json` and `.codex/hooks.json` block them, and the
rule binds either way (#4462). The hooks inspect the command line only, so a
package script that calls `pnpm dlx` itself, such as
`pnpm run theme:vendor-transpile`, is not inspected.

**Where the settings live.** `pnpm-workspace.yaml` holds all of pnpm's
settings: `overrides` (the reasons for each are in
[`docs/MAINTENANCE.md` → "The override register"](docs/MAINTENANCE.md#the-override-register)),
`catalog` (the one written range for a dependency an override pins others to),
`allowBuilds` (the only packages allowed to run install scripts, each pinned to
the exact version reviewed; pnpm fails the install with `ERR_PNPM_IGNORED_BUILDS`
on any other package or version, so a new one — or a Dependabot bump of one —
is a reviewed edit there), `nodeLinker`, `verifyDepsBeforeRun` and
`enableGlobalVirtualStore`. `.npmrc` exists for npm only.

**Bumping a package that runs an install script.** The `allowBuilds` packages
(`@prisma/engines`, `esbuild`, `prisma`, `unrs-resolver`) are
approved at one exact version each. Dependabot groups them, and the packages
that pull them in, into their own `install-scripts` PR, so the ordinary
minor-and-patch group is not held up. That works only because every other npm
group lists each `install-scripts` pattern under `exclude-patterns`: Dependabot
scores group matches rather than taking the first, so group order alone let
them slip into the catch-all (#4364). `verify` runs
`node scripts/ci/check-allow-builds.mjs` before the install; it fails when the
two lists differ in either direction, when an approved package matches no
`install-scripts` pattern, and when an approval no longer matches the version
`pnpm-lock.yaml` resolves, naming the package and both versions. Adding a
package to `allowBuilds` therefore also means adding a pattern that matches it
to both groups in `.github/dependabot.yml`: the `install-scripts` group's
`patterns` and the other group's `exclude-patterns`. Dependabot groups by the **direct**
dependency it bumps, not by the approved package. So the direct dependencies
that pull an approved package in (`pnpm why <package>`; today `tsx`, `vite`,
`vitest`, `@vitest/coverage-v8`, `@sentry/nextjs`, `prisma`, `@prisma/client`,
`eslint-config-next`) need a matching pattern too. The check doesn't verify
those; keep them by hand when adding a direct dependency. When that
check, or the install itself with `ERR_PNPM_IGNORED_BUILDS <name>@<version>`,
fails on a bump:

1. Read what that version's install script does (its `package.json`
   `scripts.preinstall`/`install`/`postinstall`, and the file it runs).
2. If it is acceptable, change that one line of `allowBuilds` in
   `pnpm-workspace.yaml` to the new version and run `pnpm install`.
3. Commit it on the Dependabot branch. Dependabot then stops rebasing that PR,
   so merge it promptly or recreate it with `@dependabot recreate`.

A new package that wants an install script is added the same way, at an exact
version; one whose script is not needed is listed as `false`, like `core-js`.

**A run never installs by itself.** `verifyDepsBeforeRun: error` makes
`pnpm run`/`pnpm exec` stop with `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN` when
`node_modules` no longer matches `package.json`, the lockfile or
`pnpm-workspace.yaml`, instead of pnpm 11's default of quietly running a
non-frozen install that can rewrite `pnpm-lock.yaml`. When you see it, run
`pnpm install` yourself (after a `main` merge, `pnpm install --frozen-lockfile`).
Agents install only when authorised (`AGENTS.md` → "Orchestration Model").

**Removing a worktree.** Use `pnpm run worktree:remove <path>`, run from outside
that worktree, not a bare `git worktree remove`, which fails half-way on pnpm's
junctions and follows any other link it meets: see
[`docs/agents/CODEX_WORKFLOW.md`](docs/agents/CODEX_WORKFLOW.md) §3.

**The strict layout.** `nodeLinker: isolated` (owner decision on #3673) means
code sees only the packages it declares. An import must name a package listed in
`package.json` `dependencies` or `devDependencies`; an undeclared ("phantom")
import that npm's flat tree let work by accident fails. Fix it by declaring the
package with `pnpm add`, never by switching the layout to `hoisted`.

## Development Rules

- Read the Next.js versioned docs in `node_modules/next/dist/docs/` before
  changing framework APIs.
- Keep money values in integer cents.
- Build those cents at one of two boundaries, never inline (#2685). An amount a
  PERSON typed goes through `parseDecimalDollarsToCents` in
  `src/lib/money-input.ts` (or `parseSignedDecimalDollarsToCents` where a
  negative is a real amount), which reads the digit groups as integers rather
  than scaling a decimal through a double. It returns `null` for anything
  outside the grammar, and that `null` must reach the person as a visible
  validation error — never a substituted `0`, a `null` payload field, or a
  silently retained previous value. An amount an accounting provider has already
  parsed into a number, such as a Xero API amount, has no decimal text left to
  read, so it goes through `providerAmountToCents` in
  `src/lib/money-provider-amount.ts` instead; its `Math.round(value * 100)` is
  frozen, because that is what live reconciliation computes. Lint and
  `src/lib/__tests__/money-cents-guard.test.ts` enforce this over non-test code
  in `src/`, `scripts/` and `prisma/`. The rule matches the composition, not
  `parseFloat` by name, so percentages and `Math.round(n * 100) / 100` rounding
  stay legal. A site that genuinely needs an exemption is added to the exported
  `MONEY_GUARD_EXEMPTIONS` array in `eslint.config.mjs` with a written reason —
  never an `eslint-disable`. That array is the list the guard test READS, so
  adding an entry is a move that passes CI rather than one that trades a lint
  failure for a test failure.
- Keep booking dates as New Zealand date-only values unless a feature explicitly
  requires time-of-day semantics.
- Never hand-write a date-only encoding. `formatDateOnly`, `formatMonthOnly` and
  `dateOnlyFromIsoString` in `src/lib/date-only.ts` are the only place in `src/`
  that may write `toISOString().slice(0, 10)`, and an `eslint` rule refuses the
  spellings it names across `src/`, `scripts/` and `prisma/` (#2684) — the ISO
  cut in every `slice`/`substring`/`substr`/`replace` form, `.split("T")` taken
  with `[0]`, `.at(0)` or `.shift()`, the same cut assembled through a local, and
  a date key built from `getUTCFullYear()`-style parts. It reads syntax, so it is
  a guard rather than a sandbox: `eslint.config.mjs` lists beside the rule both
  what it catches and the forms that still get past it. Pick the helper that
  matches what the value MEANS: `formatDateOnly` for a `@db.Date` calendar day
  (INV-DATE-010 says the stored value is an encoding rather than a moment;
  INV-DATE-019's first exact boundary, with INV-DATE-026, is what blesses reading
  it back in UTC — do not cite 010 for a decode, #3080),
  `formatDateOnlyForTimeZone` for a real instant such as
  `createdAt`, whose UTC day is the previous New Zealand day all morning, and
  `todayDateOnlyForTimeZone` / `getTodayDateOnly` for "today" (INV-DATE-019).
  Do not wrap an encoder in an exported one-line rename, and do not rebuild the
  truncation inside a helper of your own — that is how a whole class of these
  went unaudited, and `date-only-encoding-guard.test.ts` refuses both.
- Keep external payment, accounting, and email calls outside long database
  transactions where possible.
- Never type a raw-SQL result and read it. `$queryRaw<SomeRow[]>` is an
  unchecked cast — raw SQL returns the *physical* column names, so a name the
  type gets wrong arrives as `undefined` rather than as an error, and that
  silently disabled a promo cap and a discount for months (#2289). Taking a row
  lock? Use `$executeRaw` on a statement that selects a constant
  (`SELECT 1 … FOR UPDATE`) and read what you need through the Prisma model.
  Genuinely cannot express it through a model? Validate the rows with
  `decodeRawRows` from `src/lib/raw-sql-rows.ts`, which also documents what
  Postgres really sends (`COUNT(*)` is a BigInt; `numeric` is a
  `Prisma.Decimal`). Lint and
  `src/lib/__tests__/raw-sql-shape-guard.test.ts` both enforce this over
  non-test code in `src/`, `scripts/` and `prisma/`, in either call form —
  a tagged template or a `Prisma.sql` composition passed to the call. Tests are
  deliberately exempt: a test's raw statement runs against a throwaway database
  and its result is asserted on the spot.
- Do not add plaintext token storage; bearer tokens should be stored hashed or
  encrypted as appropriate for their use.
- Hand-edit `prisma/schema.prisma`; never run `pnpm exec prisma format`. The
  formatter realigns column whitespace across models a change does not touch,
  which inflates diffs, creates merge-conflict surface for concurrent schema
  PRs, and makes `git blame` noisier. Existing realignment churn is accepted
  once landed — do not ship whitespace-only reverts (#1567).
- Update docs whenever a feature is added, changed, or removed, and when public
  setup, deployment, architecture, or environment contracts change. Ship the
  README, `docs/` guides, and implementation notes in the same PR as the code.
- Write the changelog entry as a `changelog.d/` fragment, not as an edit to
  `CHANGELOG.md` (see below).

## Changelog Entries

Changelog entries are written **one file per pull request** in `changelog.d/`,
because every branch editing the top of `CHANGELOG.md` made concurrent branches
conflict on that file daily (#2452).

1. Add `changelog.d/<pr-number>-<short-slug>.md` — for example
   `changelog.d/2448-booking-request-tolerant-reads.md`.
2. Write the entry exactly as it should appear in the release notes: one or more
   top-level `- ` bullets, opening with a bold plain-English headline that ends
   with the issue number in brackets. No headings, no version, no date.
   [`changelog.d/README.md`](changelog.d/README.md) carries the full house style
   and a worked example.
3. If the change genuinely needs no entry — a pure internal refactor, a
   comment-only change — put the no-entry marker documented in
   `changelog.d/README.md` on its own line in the pull request body instead.

The `verify` job fails a pull request that changes anything under `src/` or
`prisma/` (test files aside) and carries neither a fragment nor that marker.
Documentation-only, test-only, and workflow-only pull requests are never asked
for one. Editing `CHANGELOG.md` directly does not satisfy it (#5263): only the
release compile writes that file, and its pull request passes because it changes
no application source.

At release time `pnpm run release:cut prepare` compiles the fragments into a
version section on a release-prep branch, and `pnpm run release:cut publish`
tags the merged result (`docs/MAINTENANCE.md`, "Public Reference Release
Checklist"). Name a fragment `*.feature.md` when it adds something new, so the
release is minor rather than a patch (`changelog.d/README.md`, "Patch or minor").

## Validation

**Automated agents** follow `AGENTS.md` → "Per-issue pipeline": focused local
checks (Prisma generation, lint, typecheck, related and named tests, mutation
checks), then a draft PR whose CI runs the full suite and build. They run the
full gate below only to diagnose a CI failure or when CI is unavailable.

**Human contributors** may run the focused checks and rely on PR CI in the same
way, or run the full gate before opening a PR:

```bash
pnpm run audit:deps            # the same gate CI runs, with the same threshold
pnpm run lint
DATABASE_URL=postgresql://user:pass@localhost:5432/tacbookings pnpm exec prisma validate
DATABASE_URL=postgresql://user:pass@localhost:5432/tacbookings pnpm run knip
pnpm test
pnpm run build
git diff --check
```

For UI and accessibility changes, use the staging workflow described in
`docs/STAGING_ACCESSIBILITY.md`. Do not run broad browser automation against a
live production site.

### Tests never see the real date

`pnpm test` runs with "today" frozen at **1 July 2026**
(`2026-07-01T00:00:00.000Z` — midday in NZ, so a UTC runner and an NZ club agree
on the calendar day). It is installed once for every test file in
`vitest.clock-setup.ts`, and only `Date` is faked, so real timers still drive awaited
promises.

Write date fixtures relative to that instant and they stay correct for good:
`2026-08-01` is the future, `2026-06-01` is the past. Do not write a fixture
against the real clock, and do not opt a file out because it wants a *different*
fixed date — pin that one in the file's own `beforeAll`, which wins over the
default. Use a `beforeEach` instead if the suite also hands the clock back with
`vi.useRealTimers()`, because the re-freeze restores the default instant rather
than your pin. Measure elapsed time with `realElapsedMs` from
`src/lib/__tests__/helpers/clock.ts`; under the freeze `Date.now()` is a
constant, so a `Date.now()` stopwatch reads `0` and a `Date.now()` deadline never
expires.

A file that genuinely needs the real wall clock calls
`optOutOfFrozenClock("<reason>")` at module top level and is added to the counted
allowlist in `src/lib/__tests__/frozen-test-clock.test.ts`. The
`Clock rollover canary` workflow — on pushes to `main`, nightly, and on manual
dispatch, but deliberately never as a pull-request check — re-runs the suite with
the machine's **real** clock wound forward by a day, a month and a year, which a
frozen test cannot notice and an escaped one can, to catch anything the freeze
misses.

`docs/TESTING.md` has the full convention, the `TEST_CLOCK_OFFSET_DAYS` /
`TEST_CLOCK_ISO` overrides for reproducing a specific rollover locally, and why
this exists (four separate calendar rollovers turned CI red on every open branch
at once).

### Dead-code gate (knip)

`pnpm run knip` is a blocking CI check (the `verify` job runs `pnpm exec knip` after
generating the Prisma client). It fails the build if a pull request adds an unused file,
export, type, or dependency, so remove dead code in the same PR that orphans it.
Like the test suite, knip needs `DATABASE_URL` set to any value (an unreachable
dummy is fine) so `prisma.config.ts` resolves; without it knip errors on the
Prisma schema.

When knip reports a **false positive** — a file or export that is genuinely used
but through a path knip cannot statically trace (a shell script, a Playwright
`testMatch` regex, a framework convention export, a documented operator CLI) —
add a justified carve-out to `knip.jsonc` rather than deleting live code:

- Prefer an `entry` declaration for a file that is a real entry point (a script,
  a runtime hook, a tool invoked outside the import graph).
- Use a file-scoped `ignoreIssues` rule (for example
  `"path/to/file.ts": ["exports"]`) for a specific export/type/duplicate that is
  intentionally kept. Prefer file-scoped rules over directory globs, and never
  disable an issue type globally.
- Every entry and ignore entry gets a one-line comment explaining why it is
  safe. Decisions the owner has already accepted keeping (shadcn `ui/*` idiom
  exports, Next/NextAuth convention exports, type-only exports, e2e test-seam
  helpers) are recorded in issue #1129 / PR #1178.

## Commit under your GitHub noreply address

This repository is public. Every commit publishes its author and committer
email, and history here is never rewritten, so an address on a merged commit
stays public for good. Please commit under a GitHub noreply address: one ending
in `@users.noreply.github.com`, or exactly `noreply@github.com`, which GitHub
itself uses on commits it makes. The required `Secret scan (gitleaks)` check
looks at every commit a pull request adds, merge commits included, and warns
about any whose author or committer email is not one. The warning does not fail
the check and does not block the pull request. Asking this of every
contributor, not only of agents, was the choice of the lane that added the
check (ALP-1007), not an owner decision.

The check used to fail such a pull request, and the branch was rebuilt to clear
it. The owner has decided to stop rebuilding pull requests for this and to
accept such commits, since the address concerned is already widely on `main`
(owner decision, 20 Dec 2026, decision pop-up; Sekreton ALP-1019). Reporting
the commit, rather than failing it, is the lane's design, not an owner
decision. The check still fails when it cannot read or judge the pull request's
commits (a missing or malformed SHA or branch name, a shallow clone, a missing
head or base, the rule not answering), because a check that quietly checked
nothing would be worse than none.

Your noreply address is on GitHub under Settings > Emails. Set it for this
clone:

```bash
git config user.email '<id>+<login>@users.noreply.github.com'
```

Commits made on GitHub's website (its "Update branch" button, say) use the
email your GitHub account commits with, which is set on the same page. That
includes the merge commit GitHub makes when a pull request is merged. That
commit is not in the pull request, so the check never sees it, and the check
does not run on a push: whoever merges on GitHub needs "Keep my email
addresses private" turned on there, or that merge commit carries their own
address.

To have a commit under another address refused on your machine, by the same
rule CI uses, install the hook the agents' sandboxes install, as
`prepare-commit-msg` (the one hook git runs for every way a commit is made;
the script's header has the table). It replaces any existing hook of that name:

```bash
hooks_dir="$(git rev-parse --git-path hooks)"
cp scripts/ci/commit-identity-hook.sh "$hooks_dir/prepare-commit-msg" &&
  chmod +x "$hooks_dir/prepare-commit-msg"
```

The hook is an aid, and since the CI check only warns, it is the one thing
that stops such a commit being made. It lets one commit through under any
address, with a warning: one whose first line is exactly the subject Sekreton
gives its own save of an agent's uncommitted work, so the platform never loses
work. The CI check warns about that commit too. Both the strictness and this
exemption are the lane's choice, not an owner decision.

To run the CI check on your branch before you push:

```bash
PR_BASE_SHA="$(git rev-parse origin/main)" PR_HEAD_SHA="$(git rev-parse HEAD)" \
PR_BASE_REF=main PR_DEFAULT_BRANCH=main bash scripts/ci/check-pr-commit-identity.sh
```

If the check warns:

- **Not yet pushed:** set the noreply address, then make the commits again
  under it. For the last commit, `git commit --amend --reset-author --no-edit`.
- **Already pushed:** the pull request is not blocked, and nothing has to be
  rebuilt. A pushed branch is never rewritten here, by force-push or any other
  route (`AGENTS.md` "Safety"), so the address stays on the commits already
  pushed. If you would rather it was not on this pull request, build the change
  again on a fresh branch from the base, under the noreply address, and open a
  new pull request from it. That is optional.

If the check fails, it could not read or judge the commits (for example the
checkout is shallow, the noreply rule did not answer, or the remedy text could
not be printed): read its message, which names what is wrong. A shallow clone
needs `fetch-depth: 0`.

The check lists each such commit by short SHA and subject, and never prints the
address: this repository's Actions logs are public too.

## Pull Requests

For public contributions:

1. Fork the repository or create a branch in a clone you control.
2. Keep changes focused on one bug, feature, or documentation task.
3. Do not include real member data, payment data, accounting exports, tokens,
   credentials, production logs, or screenshots containing private information.
4. Run the validation commands below and include the results in the PR body.
5. Call out any migration, environment, deployment, or external-service changes
   explicitly.

Each PR should include:

- a concise summary of the user-facing or operational change
- a `changelog.d/` fragment, or the no-entry marker in the PR body
- a `## Plan Deviation` answer: `None`, or each material deviation from the
  issue's plan with a link to the owner's answer
  ([`docs/agents/ISSUE_WORKFLOW.md`](docs/agents/ISSUE_WORKFLOW.md#plan-deviation));
  over 800 changed lines, a one-line `large-pr:` reason
- validation commands and results
- migration notes, if schema or data behaviour changes
- a verification fixture for any migration that **rewrites existing data** (a
  backfill, repair, or value transform), under `prisma/migration-verification/`.
  CI runs those against a real PostgreSQL holding realistic pre-state, and fails
  the build naming the migration when one ships without a fixture. See
  [`docs/BLUE_GREEN_MIGRATION_POLICY.md`](docs/BLUE_GREEN_MIGRATION_POLICY.md)
  → "Data-migration verification"
- deployment or configuration notes, if environment variables or external
  service settings change

Keep unrelated refactors out of feature and bugfix PRs.

## Merging

Automated agents follow the `AGENTS.md` "Completion and Merge" merge gate, the
one statement of who may merge what. Always merge with a merge commit; never
squash or force-push.

### Branch protection

`main` is branch-protected; force-pushes and branch deletions are blocked. The
code-owner requirement was removed on 7 Oct 2026 (#3959); who may merge what is
`AGENTS.md` → "Completion and Merge". What is applied today is below, followed by
the owner's checklist for rebuilding it.

#### Required checks applied today

| Required check | Status | Job | What it gates |
| --- | --- | --- | --- |
| `verify` | applied | `ci.yml` → `verify` | knip, PR-body gates (the `## Plan Deviation` and `## Concurrency And Lock Impact` sections fall back to [`pr-notes/<branch>.md`](pr-notes/README.md) at the PR's head commit when the description lacks them; #5308) and the other cheap checks itself, then one fail-closed same-attempt poll of four independent full-suite test shards (#3431), the `Typecheck`, `Lint` and `Production build` jobs (#4425), the four `Real-PostgreSQL suites (n/4)` shards (`realdb-all`, every `*.realdb.test.ts` file except the race protocol's and any quarantined one, each shard its share against its own Postgres service; #4907, owner decision 11 Nov 2026; split in #5670) and the `Advisory-lock race protocol` job (`advisory-lock-races`, the race-protocol file against its own Postgres service, the only job that runs it; #5672, moved out of `Migration drift check`). None of those jobs is a required context itself; a failed, cancelled, timed-out, skipped or missing one fails `verify`. It no longer runs the dependency audit (#2946) |
| `Migration drift check` | applied | `ci.yml` → `migration-drift` | migrations reproduce `schema.prisma`; the real-Postgres lock harnesses except the advisory-lock race protocol, which runs in its own job that `verify` requires (#5672). On a pull request that changes nothing in `CHANGE_SCOPES.migrations` (`scripts/ci/change-scope.mjs`), its migration-only steps skip (drift, partial indexes, two migration tests; a step-level skip, #4425). Every real-Postgres proof that imports app code still runs |
| `Data migration verification` | applied | `ci.yml` → `data-migration-verification` | data-rewriting migrations against realistic pre-state; its two migration-only proofs skip like `Migration drift check`, and the school naming races always run (#4425) |
| `Static analysis gate` | applied | `ci.yml` → `static-analysis` | Semgrep: four registry packs **plus** `.semgrep/rules/**` and their fixtures |
| `Playwright E2E` | applied | `e2e.yml` → `playwright` | the browser suite: runs the accessibility fixture contract (`test:e2e:a11y-fixture`) before shard 1, runs shard 1 and fails closed unless `E2E shard (2/4)`, `(3/4)` and `(4/4)` pass (#4397; four shards since #5671) |
| `E2E multi-lodge` | applied | `e2e.yml` → `multi-lodge` | the multi-lodge browser suite (#4397: waits for the run's image and database in a step, never `needs:`) |
| `Secret scan (gitleaks)` | applied | `ci.yml` → `secret-scan` | on a pull request, the commits it adds (merge commits included) and the checked-out tree; on every push, `main`'s whole history and the tree (#2686, #5673). A step-level skip of the history scan on a pull request; the job always reports a real result. On a pull request it also warns about, and does not block on, any added commit, merge commits included, whose author or committer email is not a GitHub noreply address; it still fails when it cannot read the commit range (ALP-1007, ALP-1019, `scripts/ci/check-pr-commit-identity.sh`; see [Commit under your GitHub noreply address](#commit-under-your-github-noreply-address)) |
| `Image security gate (Trivy CRITICAL)` | applied | `ci.yml` → `docker-image-security` | CRITICAL image vulnerabilities. HIGH stays advisory (#2686). On a pull request it builds and scans only when dependencies, `patches/`, the Dockerfile, a compose file, `.dockerignore`, `.trivyignore` or the workflow changed; every push scans (#4425, owner decision). The same job checks that the browser bundle carries the version and not the nonce seed, so a change to `next.config.ts`, `src/instrumentation-client.ts`, `src/lib/app-version.ts` or the release-nonce modules also builds it on a pull request (#5262). The full list is `CHANGE_SCOPES.image` in `scripts/ci/change-scope.mjs` |
| `Dependency audit` | applied | `ci.yml` → `dependency-audit` | `pnpm audit --audit-level=high`. Split out of `verify` (#2946), where a failing audit skipped lint, the ratchet, `prisma generate`, typecheck, knip, `pnpm test` and the build on every branch (#2945) |

**Two workflows report on the money modules and are not required** (#4459):
`Money coverage ratchet` (`money-coverage.yml`, a pull request that changes code,
tests, scripts or dependencies) goes red when money-module coverage is lower than
the latest `main` run's (the committed `scripts/ci/money-test-baseline.json` when
there is none), and
`Stryker on the money modules` (`money-mutation.yml`) runs nightly and on demand,
never on a pull request. Neither belongs in `verify` or in branch protection;
[`TESTING.md`](docs/TESTING.md#coverage-and-mutation-testing-of-the-money-modules)
says how each reports.

**A required job never skips by a job-level `if:` or `needs:`** (#4397, #4425):
GitHub counts a skipped required check as passing. A job that may skip work
decides in a step (`scripts/ci/change-scope.mjs`, `e2e-scope.mjs`) and skips its
heavy steps only on an explicit `needed=false`, so a push or any failure to
classify the change runs everything. A job that reaches a required check
through another's gate step (`require-test-shards.mjs`) takes no condition
either: the gate fails on a skipped job. Renaming such a job means renaming it
in the gate's `--job` too.

**How long a gate waits is set by the jobs it waits for** (#5222). Each call
to `require-test-shards.mjs` states two allowances: `--max-queue-minutes`, how
long an awaited job may wait for a runner, and `--max-run-minutes`, the longest
`timeout-minutes` among the awaited jobs. It gives up only after both plus five
minutes' grace. A job that fails, is cancelled or hits its own limit fails
the gate at the next poll, so the long wait only matters for a job that never
gets a runner.

| Gate | Runner queue | Longest job limit | Total wait | Gate job's limit |
| --- | --- | --- | --- | --- |
| `verify` | 60 | 45 (`Test shard`; `Real-PostgreSQL suites (n/4)` is 25; `Advisory-lock race protocol` is 35) | 110 | 130 |
| `Playwright E2E`, shards 2-4 | 25 | 45 (`E2E shard`) | 75 | 165 |

The numbers are set in the workflows. `scripts/ci/require-test-shards.test.mjs`
fails if a run allowance stops matching its jobs' `timeout-minutes`, a gate
job's limit is too short for its wait, or this table stops matching the gate
steps' flags and the gate jobs' `timeout-minutes` (#5362). Before #5222,
`verify` waited a flat 45 minutes. The real-PostgreSQL job, then one job, once
queued 37 minutes for a runner and then passed, but `verify` had already gone
red.

A job's limit covers its checkout too. The `Real-PostgreSQL suites (n/4)` shards
and `Advisory-lock race protocol` read no git history, so they download one
commit, not all of it (ALP-1228, ALP-1232;
[`docs/TESTING.md`](docs/TESTING.md) says what holds them to that).

The long wait has a cost: a gate job holds its hosted runner for the whole
of it, up to its total wait in the table above, so on a backlog day the
waiting gates take runner slots the jobs they wait for could use, and can
lengthen the queue. That cost arises only in a run that would once have timed out; a run
whose jobs start promptly releases the gate as soon as they finish.

**A waiting gate rides out a brief Actions API outage, and nothing else**
(#5362). Both waiting gates (`require-test-shards.mjs` and
`wait-for-run-artifacts.mjs`) read the API through `getActionsApiJson`. An
HTTP 5xx, a 429, a 403 that is a rate-limit refusal (`x-ratelimit-remaining: 0`
or a `Retry-After`, read by `scripts/lib/github-rate-limit.mjs`), and a request
that takes longer than `FETCH_TIMEOUT_MS`, never reaches GitHub or has its
answer cut off are tried again: up to `MAX_API_ATTEMPTS` tries, with a wait
that starts at `FIRST_RETRY_DELAY_MS` and doubles up to `MAX_BACKOFF_MS`, or
longer if GitHub asks. A retry that would pass the gate's total wait is not
made: the gate fails there. Any other 4xx, a body that is not JSON and a
payload in the wrong shape fail the gate at once. The constants live in
`scripts/ci/require-test-shards.mjs`, whose tests pin the behaviour.

Both gates poll every `FAST_POLL_INTERVAL_MS` for their first
`FAST_POLL_MINUTES`, then every `SLOW_POLL_INTERVAL_MS`, and the artifact wait
skips its artifacts read until a job that uploads them has started. Every
waiting gate in every concurrent run shares the repository's `GITHUB_TOKEN`
budget ([GitHub: 1,000 requests an hour per repository](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github_token-in-github-actions)),
so this lowers the chance of a rate-limit refusal on a backlog day, but does
not rule it out. Three costs were accepted: a job that ends after the first
minutes is seen up to one slow interval later, which adds up to a minute to
`verify`'s finish; `Playwright E2E` and `E2E multi-lodge` wait for their image
and database artifacts on the same schedule
(`.github/actions/e2e-run/action.yml`), so each can start its suite up to one
slow interval after the artifacts appear, holding its runner meanwhile; and
when GitHub asks for a long wait the gate sleeps it in one go, so a job that
fails meanwhile is reported only when the sleep ends.

**The PR-body gates read the description from a file, never an environment
variable** (#4053). `verify` writes `.pull_request.body` from
`$GITHUB_EVENT_PATH` to `$RUNNER_TEMP/pr-body.md` and the gates open it
through `PR_BODY_FILE` (`readEventPrBody` in `scripts/ci/pr-body.mjs`), as their
fallback behind the live body fetched from the pulls API. Linux caps one
environment string at 128 KiB, so a description past that size (PR #3924 reached
173 KB) used to stop the runner starting the step's shell ("Argument list too
long") and turn `verify` red with no finding. Do not reference
`github.event.pull_request.body` on any non-comment line of a workflow or action;
`scripts/ci/pr-body-file.test.mjs` fails if it comes back. Keep a long
description short anyway: link the review history rather than pasting it.

**The Plan Deviation check fails; the size check only warns** (#4463, #4633).
A missing, empty or unlinked `## Plan Deviation` section fails `verify` and
`pnpm run pr:check`. Only a known, nonempty diff restricted to `package.json`,
`pnpm-workspace.yaml` and `pnpm-lock.yaml` is exempt, regardless of author.
An unknown diff keeps the section required. The size check
(`scripts/ci/check-pr-size.mjs`) only ever warns: over 800 changed lines, not
counting files `.gitattributes` marks `linguist-generated`, with no `large-pr:`
line. `pnpm run pr:check` reports that check as `WARN`.

**The concurrency declaration is owed for what a file is, not only its name**
(#5038). `verify` and `pnpm run pr:check` require a complete
`## Concurrency And Lock Impact` section, and refuse a ticked `N/A`, when the
pull request changes `prisma/schema.prisma`, anything under
`prisma/migrations/`, or a non-test file under `src/lib` or `src/app/api` whose
path names a sensitive area (booking, capacity, payment, refund, credit,
settlement, waitlist, webhook, cron, Xero, Stripe, membership, member lifecycle)
and which could take part in a race. Such a file is exempt only when its whole
text, at the pull request's head and at its merge base, is synchronous and
holds no transaction, database write, raw SQL, lock or lock-helper call,
database client or re-export, and every local module it imports at runtime,
followed through the whole import graph at the head, holds none either.
Message wording, constants, types and pure calculations are exempt. An `async`
route that only calls a writer in another module is not, and nor is a
synchronous file that forwards to one (`return settleBooking(id)`).

The gate reads the whole file, never the changed lines, and reads it from git
rather than the working tree. It fails closed: a deleted or renamed-away file, a
file it cannot read and a diff it cannot resolve all count as sensitive. The one
definition is `isConcurrencySensitiveChange` in
`scripts/ci/check-pr-concurrency-declaration.mjs`. Its patterns over-match on
purpose, so widen them freely and narrow one only with a measured list of the
files that become exempt.

**Adding a required context is a three-step sequence, and doing it out of
order breaks every open pull request** — whenever a job producing a required
context is added or renamed. A branch predating the merge produces none of the
new names, and a required check that has never reported sits on
"Expected — waiting for status" forever:

1. merge the change that adds or renames the job;
2. then add that job's context to branch protection;
3. then merge the new `main` into every open pull request branch, oldest first,
   following [`AGENTS.md` → "Safety"](AGENTS.md#safety) for branch-history handling.

**Between step 1 and step 2 the new context is a red check, not a merge
block.** Splitting out `Dependency audit` (#2946) opened exactly such a gap:
`verify` had stopped running the audit, so a high advisory reddened a check
nothing enforced. Close such a window promptly.

**Read the applied list rather than trusting this table** — but an agent
session cannot: the machine account holds `push`, not `admin`, so the endpoint
404s for it. **That 404 means "not permitted", never "not protected"**; check
`gh api user -q .login` first. Ask the owner to run:

```bash
gh api repos/thatskiff33/AlpineClubBookingsNZ/branches/main/protection \
  --jq '{checks: .required_status_checks.contexts,
         strict: .required_status_checks.strict,
         approvals: .required_pull_request_reviews.required_approving_review_count,
         code_owners: .required_pull_request_reviews.require_code_owner_reviews,
         dismiss_stale: .required_pull_request_reviews.dismiss_stale_reviews,
         enforce_admins: .enforce_admins.enabled}'
```

A second trap: this repository also carries a *ruleset*, "Protect Main
Branch", whose enforcement is `disabled`. Rulesets never appear at the
endpoint above, so editing one changes nothing while appearing to work;
`gh api repos/<owner>/<repo>/rules/branches/main` lists what a ruleset really
applies — currently `[]`.

Measured 19 Aug 2026: the nine contexts above, `strict: false` (requiring
up-to-date branches serialises the queue behind full re-runs),
`required_approving_review_count: 0` (a pull request is required, a human
approval is not — #2713/#2948), `enforce_admins: false`. Code-owner review
and stale-approval dismissal were applied on 2 Oct 2026 (#3341) and removed by
the owner on 7 Oct 2026 (#3959); "Rebuilding the code-owner configuration"
below is kept as the record of how to re-apply it, should the owner choose to.

**Advisory, and deliberately NOT required** — a finding is investigated, but
it cannot block a merge: `CodeQL`, `Analyze (javascript-typescript)` and
`Analyze (actions)` (GitHub code scanning **default setup**, configured in
repository settings, not a workflow file — there is no `codeql.yml`
and adding one would require disabling default setup); `Semgrep OSS`
(the code-scanning check GitHub raises from `Static analysis gate`'s
SARIF — not a second scan);
`semgrep-cloud-platform/scan` (a Semgrep AppSec Platform App
configured outside this repository); `dependency-review`;
`Markdown relative-link check (offline)`; `Scheduled secret sweep` (#2852),
weekly and unrequirable; and the clock-rollover canary, which
its own workflow comment says must never become a pull-request check.
Measured on fork PRs #2782/#2813, the CodeQL contexts do not appear at
all — a second reason they can never be required.

**Never put a job-level `if:` or `needs:` on a required check.** A skipped job
DOES report a status — measured on push `66448740c`, where `dependency-review`
and `gitleaks-pr-diff` both skipped via a job-level `if:` and both reported
one; only a workflow-level `on:` filter produces none. The hazard is that
GitHub counts a `skipped` required check as **satisfying** branch protection,
so an `if:` on a security gate makes it vacuously green and the merge button
turns on. `needs:` does the same when an upstream job fails. Put the condition
on the STEP instead, where a skip leaves the job a real pass or failure.

Because `enforce_admins` is off, an admin merge can land `main` red; compare
against `main`'s own latest CI before calling a failure pre-existing. Require
each required check present on the **exact current head SHA**: a conflicted
PR gets no `pull_request` runs, so `gh pr checks` can read green off an older
head, and an empty failure list is not a passing run (#2641).

#### Finding which merge broke main

A newer merge cancels `main`'s running and queued runs of CI, E2E, Money
coverage and Docs link check, except a release merge's, which has a group of
its own and always finishes (`INV-OPS-021`, owner decision 29 Nov 2026). The
newest `main` commit's run finishes unless a re-run cancels it (step 3), but
the commits in between can have no result. So when `main` goes red, the first
red run may cover several merges. To find the one that broke it:

1. List the runs that were replaced or cancelled, with their commits:

   ```bash
   gh run list --workflow ci.yml --branch main --event push --status cancelled \
     --json databaseId,headSha,createdAt,displayTitle
   ```

   Use the workflow that went red (`e2e.yml`, `money-coverage.yml` or
   `docs-link-check.yml`) in place of `ci.yml` where it differs.
2. Take the cancelled runs whose commits sit between the last green `main`
   commit and the first red one (`git log --first-parent --oneline <green>..<red>`).
3. Re-run them oldest first with `gh run rerun <run-id>`. A re-run joins the
   same group as new merges: it cancels the run in progress there, including
   the newest `main` commit's, and the next merge or re-run cancels it. So
   start each re-run only when no run of that workflow is queued or in
   progress on `main` (`gh run list --workflow ci.yml --branch main --limit 5`),
   and if the newest commit's run was cancelled anyway, re-run it last. The
   first commit whose re-run goes red is the merge that broke `main`. "Re-run
   failed jobs" on a `main` run, for example after a flaky shard, has the same
   effect: it joins that group and cancels the run in progress, so check
   first there too. A release merge's run is in its own group, so its re-run
   cancels nothing.

The push-only gates in `verify` and `Migration drift check` already judge
those merges together: a push to `main` is judged from the last commit whose
finished run reached those gate steps, and the step `Find the last judged main
commit` says which commit that was. The file-size and function-length
ratchets split such a range themselves: each merge is judged on its own,
against its own first parent, with only the `size-allowances.d/` entries in its
own diff counted as live, and the run fails if any one merge would fail alone,
naming that merge (#5686). The migration stamp order check judges the range
together and each change in it on its own as well, so a merge stamped before
the one that landed ahead of it fails
([BLUE_GREEN_MIGRATION_POLICY.md](docs/BLUE_GREEN_MIGRATION_POLICY.md#stamp-order-is-enforced-too-against-the-same-base)).
The other gates still judge the range together, and can fail where each merge
alone passed, for example an expand and its contract migration landing in the
same window. To judge them one at a time, re-run the
cancelled run of the earlier merge, and once it has finished, re-run the failed
job: it then judges from that commit.

To rename a gate step or its job (`verify`'s `Check doc index integrity
(reachability + invariant ids)` or `File-size budget ratchet`, or `Migration
drift check`'s `Check migration safety ledger coverage`), keep the old name on
the `Find the last judged main commit` step: add `--step-was "<old name>"`
right after the `--step` it belongs to, or `--job-was "<old name>"` for the
job. Earlier runs recorded only the old name, so without the alias no run
matches, every push to `main` fails closed, and no re-run can fix it: the gates
after the resolver are skipped, so the new name is never recorded. Remove the
alias in a later pull request, once a `main` run has finished the gate under
its new name, and update the recorded names pinned in
`scripts/ci/resolve-main-push-base.test.ts` in the same pull request. That test
fails a rename that drops a recorded name without an alias, and refuses an
alias that is still a current step or job name.

#### Rebuilding the code-owner configuration

What is owned is `.github/CODEOWNERS` itself: the money surface (#3341) and,
since the owner's
[third decision on #3843](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3843#issuecomment-5967784861),
the dependency-audit security gate — `dependency-mitigations.d/`, `patches/`,
`scripts/ci/dependency-mitigation.mjs` and `scripts/ci/audit-dependencies.mjs`
— because a mitigation record can turn the required `Dependency audit` check
green. Since #3853, every `.github/workflows/**` file and `.npmrc` are also
owned because they control required CI gates and install behaviour. `package.json`,
`pnpm-workspace.yaml`, and `pnpm-lock.yaml` are deliberately not owned, so
ordinary dependency bumps need no Approve.

**Applied by the owner on 2 Oct 2026** (owner decisions of 26 Sep 2026 on
#3341: code-owner review, option A; stale approvals dismissed on push). Step 4's
test passed on #3807/#3808, recorded on #3341; the steps stay here so the
configuration can be rebuilt. Agents
must not make this change; it is a repository setting.

1. Once the pull request that adds `.github/CODEOWNERS` has reached `main`
   (GitHub reads the file from the pull request's base branch), open
   Settings → Branches → the classic rule for `main`. Not the ruleset called
   "Protect Main Branch": it is disabled, and editing it changes nothing.
2. Under "Require a pull request before merging":
   - tick **Require review from Code Owners**;
   - tick **Dismiss stale pull request approvals when new commits are pushed**;
   - leave **Require approvals UNTICKED**. The API reports that as
     `required_approving_review_count: 0`; ticking it offers no 0 and sets 1,
     which is the repo-wide review step 5 forbids.

   Change nothing else, and save.
3. Read the settings back with the `gh api` command under "Required checks
   applied today" above. Expect `approvals: 0`, `code_owners: true` and
   `dismiss_stale: true`, with the nine checks unchanged.
4. Test it on two throwaway branches off `main`, each opened as a pull request
   by `thatskiff33-agents` (GitHub never counts a code owner's approval of
   their own pull request):
   - **A** changes one line of an owned file, for example a blank line at the
     end of `docs/invariants/money.md`;
   - **B** changes one line of an unowned file, for example `docs/README.md`.

   Expected: once its checks pass, **A** reports "Review required" from
   `@thatskiff33` and stays blocked for the agent account, while **B** can be
   merged. Then Approve **A**, confirm it unblocks, push a second commit to it,
   and confirm the Approve is dismissed and it blocks again. Record what
   actually happened on #3341, then close both pull requests unmerged and
   delete the branches.
5. **If A is not blocked while approvals are unticked, do not tick them.** A
   count of 1 requires an approval on every pull request, which is the
   repo-wide review the 18 Aug 2026 decision rejected and #3341 kept out of
   scope. Record the result on #3341 and bring the trade-off back to the owner
   as a decision instead.

Once it is on, a code-owned pull request **you author yourself** can only merge by
admin bypass: GitHub never counts the sole code owner's Approve of their own
pull request.

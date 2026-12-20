# #4815 composition record: the census probes, the epic-diff census list and the role switcher

**Audience: Developer, Agent.** Issue #4815 (admin hubs C18), the three items
the partial record from PR #5899 left open. Everything here is the building
task's own run (Sekreton ALP-1013), not an independent check, and nothing here
is an owner decision. #4815's third comment (16 Nov 2026) is a request for
evidence, not an owner decision.

**What was read.** Sections 1 and 2 report the original run at `a5375e02c8`:
`main` at `a3971e6b8e` (with #5899 merged as `4a82409ea7`) plus this PR's two
test changes. `main` at `f46249c363` was then merged in; it changes only files
under `docs/`, `pr-notes/` and `changelog.d/`. Section 3 distinguishes those
results from the review checks at `27a93a5b13` (including `main` at `ec29abe844`).

## 1. One deliberate break per named census

Each of the 21 named censuses under `src/lib/__tests__/` went red when the code
or data it checks was broken. No test file was edited. Each break was made in
this sandbox only, run by name with `pnpm run test:named <file>`, then undone
by the reverse edit or by deleting the probe file (never `git checkout` or
`git stash`), and `git status` was clean before the next one. After the last
one, `git diff --stat a5375e02c8` was empty. Nothing from a break was staged or
committed.

Each entry is: change made; test that went red, with its message; restored.

1. **`admin-hubs-registry`.** Change made: a new page
   `src/app/(admin)/admin/zz-probe/page.tsx` with no registry entry. Went red
   (2 failed, 102 passed): "every admin page is registered exactly once >
   registers each page directory on disk once, and nothing that is not on
   disk" and "… > expects a moved page at its hub path, not its old path",
   both `expected [ "src/app/(admin)/admin/zz-probe/page.tsx (/admin/zz-probe)
   has no registry entry" ] to deeply equal []`. Restored: directory deleted;
   clean.
2. **`admin-hub-route-parity`.** Change made: in
   `src/lib/admin-hubs/hubs/lodge-ops.ts`, the `lockers` page's
   `flags: ["lockers"]` became `flags: []`. Went red (5 failed, 159 passed):
   "every page's OLD path answers exactly as main's hand-written map did > for
   the page, a child, its trailing slash and every directory above it",
   received `"lockers (/admin/lockers) flags: [], oracle [\"lockers\"]"`; the
   same test for the HUB path (`/admin/lodge-ops/lockers`); "the generated old
   half is main's hand-written page half > has the same module gates, and the
   one exemption at both paths"; and two "the Lodge hub keeps each page's own
   admission (C11 #4808)" tests. Restored: reverse edit; clean.
3. **`admin-route-map-drift`.** Change made: a new unguarded route
   `src/app/api/admin/zz-probe/route.ts` (one `GET`). Went red (1 failed, 6
   passed): "admin route-map drift guard (#1322) > maps every admin page and
   /api/admin route to a specific area or an allowlisted overview route",
   `expected [ "src/app/api/admin/zz-probe/route.ts (/api/admin/zz-probe):
   lands on the overview catch-all. Fix one of: …" ] to deeply equal []`.
   Restored: directory deleted; clean.
4. **`admin-route-authorization-proof`.** Change made: in
   `src/app/api/admin/work-parties/route.ts`, the `GET` guard's area `lodge`
   became `membership`. Went red (2 failed, 31 passed): "the explicit
   permission each handler passes is reviewed (#2975) > pins every divergence
   between a handler's own gate and the route map", `expected [ "GET
   /api/admin/work-parties -> membership:view" ] to deeply equal []`; and "the
   reviewed route-to-area anchors, enforced through the real guards > admits
   the area's own holder and refuses every other area's",
   `"/api/admin/work-parties is a lodge route: \"membership:view only\" should
   have been REFUSED and was admitted"`. Restored: reverse edit; clean.
5. **`admin-route-area-matrix`.** Change made: in
   `src/lib/admin-hubs/hubs/system.ts`, System Health's `area: "support"`
   became `"membership"`. Went red (2 failed, 12 passed): "admin page -> area
   pin (#4799) > resolves every page's old path to its pinned area",
   `"/admin/health: membership, pinned support"`; and "… > resolves every
   page's hub path to the same pinned area", `"/admin/system/health (hub twin
   of /admin/health): membership, pinned support"`. Restored: reverse edit;
   clean.
6. **`api-route-boundaries`.** Change made: the same unguarded probe route as
   item 3, made again and run on its own, so one probe serves two censuses.
   Went red (2 failed, 10 passed): "API route boundary metadata > requires
   every protected route family to expose an approved boundary marker",
   `"src/app/api/admin/zz-probe/route.ts: admin route lacks requireAdmin or
   legacy admin guard marker"`; and "… > requires every method of an
   admin-boundary route to reach requireAdmin", `"…/zz-probe/route.ts#GET:
   admin-boundary method does not reach requireAdmin directly, via a local
   helper, or via an allowlisted shared wrapper"`. Restored: directory
   deleted; clean.
7. **`admin-moved-page-literals`.** Change made: a new
   `src/components/zz-probe-literal.tsx` exporting the string
   `"/admin/payments"`. Went red (1 failed, 2 passed): "no production code
   spells a moved admin page's old URL > finds none outside the reviewed list,
   and every reviewed one still …", `"Link a moved page with adminHref /
   adminLink / adminAnchorHref … A literal that must stay the old path goes in
   ALLOWED with its reason.: expected [
   "src/components/zz-probe-literal.tsx:1: \"/admin/payments\"" ] to deeply
   equal []"`. Restored: file deleted; clean.
8. **`coverage-matrix-areas`.** Change made: in `docs/COVERAGE_MATRIX.md`, the
   `access-roles` row's permission area `support` became `finance`. Went red
   (1 failed, 7 passed): "COVERAGE_MATRIX.md admin areas (#4577) > names the
   permission area the route map resolves for each row", `"access-roles:
   matrix says \"finance\", route map says support"`. Restored: reverse edit;
   clean.
9. **`admin-feature-search-index`.** Change made: in
   `src/lib/admin-hubs/hubs/finance.ts`, Xero Sync's keyword `"accounting"`
   became `"bookkeeping"`. Went red (1 failed, 27 passed):
   "getAdminFeatureSearchIndex — keywords > carries the registry keywords the
   sidebar used to hold", `expected [ 'bookkeeping', 'invoices', …(2) ] to
   include 'accounting'`. Restored: reverse edit; clean.
10. **`admin-palette-lodge-scoped-pages`.** Change made: in
    `src/lib/admin-hubs/hubs/lodge-ops.ts`, the `chores` page gained
    `kind: "print",`. Went red (1 failed, 36 passed): "the palette links each
    lodge-scoped page bare > chores is offered at its adminHref, with no lodge
    in it", `expected [ '/admin/dashboard', …(114) ] to include
    '/admin/chores'` (this suite runs with the switch off). Restored: line
    deleted; clean.
11. **`next-config-admin-hub-urls`.** Change made: in `next.config.ts`,
    `redirects()` called `buildAdminUrlRules(false)` instead of
    `buildAdminUrlRules(ADMIN_HUBS_LIVE)`. Went red (28 failed, 69 passed):
    "next.config.ts as built (C18 #4815: the switch is on) > is the switch-on
    config: old URLs redirect to hub URLs, and no admin page is rewritten",
    `expected { kind: 'none' } to deeply equal { kind: 'redirect', status:
    307, url: '/admin/finance/payments' }`, and 27 per-hub "on:" redirect
    tests. Observation: that test's first check, that the built config equals
    the config loaded with the switch mocked on, passed under this break,
    because both load the same edited file; its explicit payments redirect is
    what caught it. Restored: reverse edit; clean.
12. **`admin-page-revalidation`.** Change made: in
    `src/lib/admin-page-revalidation.ts`, `revalidatePath(path, type)` (the
    branch for a page with a dynamic segment) became `void path`. Went red (2
    failed, 17 passed): "revalidateAdminPage > revalidates the member page by
    its file pattern, route group included, at either place (live=false)" and
    "(live=true)", `expected [] to deeply equal [ [
    "/(admin)/admin/members/[id]", "page" ] ]`. Restored: reverse edit; clean.
13. **`admin-preview-write-census`.** Change made: in
    `src/app/api/food-orders/[id]/received/route.ts`, the two lines calling
    `refuseWhilePreviewing` in `POST` removed. Went red (1 failed, 9 passed):
    "preview write census > refuses officer writes that decide standing under
    another helper name", `expected [ "food-orders/[id]/received/route.ts
    POST" ] to deeply equal []`. Restored: the two lines re-added; clean.
14. **`admin-preview-page-census`.** Change made: a new
    `src/components/admin/zz-preview-census-probe.tsx` calling
    `getAdminPermissionMatrix(…)`. Went red (1 failed, 3 passed): "admin
    screens follow the role preview > derives a page's matrix only through
    the preview-aware helper", `expected [
    "src/components/admin/zz-preview-census-probe.tsx" ] to deeply equal []`.
    Restored: file deleted; clean.
15. **`admin-preview-authorization`.** Change made: in
    `src/lib/admin-preview.ts`, the preview cookie's age check `>=` became
    `>`. Went red (2 failed, 34 passed): "judgePreviewCookie > rejects a
    cookie that is exactly two hours old and accepts one millisecond newer",
    `expected true to be false`; and "readHonouredAdminPreview > does not read
    the member when the cookie has expired", `expected "vi.fn()" to not be
    called at all, but actually been called 1 times`. Restored: reverse edit;
    clean.
16. **`admin-menu-role-guard-census`.** Change made: a new first line in
    `src/lib/session-guards.ts`, `import "@/lib/admin-menu-role";`. Went red
    (1 failed, 15 passed): "permission guards do not import the menu-role
    switcher > src/lib/session-guards.ts does not reach admin-menu-role",
    `expected [ …(159) ] to not include '<checkout>/src/lib/admin-menu-role.ts'`.
    Restored: line deleted; clean.
17. **`admin-hub-menu-palette`.** Change made: in
    `src/components/admin-sidebar.tsx`, the palette's landings
    `visibleLandings(…).map(` became `visibleLandings(…).slice(1).map(`, which
    drops the first landing. Went red (3 failed, 2 passed): "palette landings
    while the hubs switch is on > offers the Finance landing to a finance
    viewer, and keeps the Payments page", `expected [ '/admin/rules/fees',
    …(19) ] to include '/admin/finance'`; "… > names the Bookings landing so
    the palette does not show two Bookings entries" (`expected undefined to be
    'Bookings home'`); and "… > shows a sidebar row and a palette landing
    exactly when that root admits the sweep grid" (`expected [ …(13) ] to
    deeply equal []`). Restored: reverse edit; clean.
18. **`admin-hubs-relocation-equivalence`.** Change made: in
    `src/lib/admin-hubs/relocate.ts`, the length sort put the shortest path
    first (`a` and `b` swapped). Went red (1 failed, 4 passed): "relocating an
    admin path (C18 #4815: parsed once, same answers) > lets the longest moved
    page win, and the earlier page on a tie", `expected
    '/admin/hub-a/zz/inner/x' to be '/admin/hub-c/x'`. Observation: the four
    tests over the real registry stayed green, as that test's own comment
    says (the registry moves whole directories); only its synthetic pages see
    the order. Restored: reverse edit; clean.
19. **`admin-hub-menu`.** Change made: in `src/lib/admin-hub-menu.ts`,
    `visibleLandings`' `if (!ADMIN_HUBS_LIVE || !matrix) return [];` became
    `if (!matrix) return [];`. Went red (1 failed, 11 passed): "the hub menu >
    offers the landing of each hub whose root opens, and none while the hubs
    switch is off", `expected [ { id: 'finance-landing', … } ] to deeply equal
    []` (the switch-off case). Restored: reverse edit; clean.
20. **`hub-landing-routes`.** Change made: in
    `src/app/(admin)/admin/finance/page.tsx`, the page title `"Finance"`
    became `"Finances"`. Went red (1 failed): "hub landing routes > ties each
    landing directory to its hub prefix", `finance: expected 'import type {
    Metadata } from "next";…' to contain 'title: "Finance"'`. Restored:
    reverse edit; clean.
21. **`admin-url-census`.** Its literal-URL scan covers only `e2e/` (it also
    reads the source of the two finance pages that move themselves). Change
    made: a new
    `e2e/zz-admin-url-probe.spec.ts` with
    `expect(page).toHaveURL(/\/admin\/payments/)`. Went red (1 failed, 27
    passed): "no literal admin path in an e2e URL expectation (C17 #4814) >
    asks the registry for every admin URL a spec expects",
    `"e2e/zz-admin-url-probe.spec.ts expects a literal admin URL. Use
    adminUrl(id) from e2e/helpers/admin-url.ts so the expectation holds before
    and after the hubs switch (#4814)."`. Restored: file deleted; clean.

**Findings from the probes.**

- No census failed to go red; none needed a substitute break.
- `admin-url-census`'s test "keeps each app-literal exception only while the
  app still writes that literal" checks nothing today: its list,
  `APP_LITERAL_HREFS`, is empty, so no break can turn it red. It is armed
  only once an entry is added.
- One probe route served two censuses (items 3 and 6). Each was run on its
  own, so each red is that census's own.
- In items 11 and 18 one test in the census stayed green and another caught
  the break; both are noted above.

## 2. The census list from the epic's whole diff

**How the list was made.**

- **Changed paths.** `git -c diff.renameLimit=0 diff --name-only --no-renames
  0d678da64...a5375e02c8`: 8,350 paths. `0d678da64` is the `main` commit
  before C1. A renamed file counts at both its old and its new path, and a
  deleted path counts.
- **Candidates (judgement, not a reproducible query).** From the 3,812 files
  collected by `vitest list --filesOnly`, the task selected tests that appeared
  to read the disk, either directly or through a helper imported from a
  `__tests__/support/`, `__tests__/helpers/` or `src/test/` module. "Reads the
  disk" means it uses `readFileSync`, `readdirSync`, `existsSync`, `statSync`,
  `lstatSync`, `globSync`, `opendirSync`, `fs/promises` or `fast-glob`. That
  gave 796 candidates.
- **Reachable (judgement).** Following
  [TESTING.md → Selecting the censuses a change can reach](../TESTING.md#selecting-the-censuses-a-change-can-reach),
  each candidate was read whole, with the helpers it imports. A candidate is
  reachable when it names any of these: a changed path; a directory above a
  changed path (segments joined from `join(…)` and `resolve(…)` calls count,
  so `join(process.cwd(), "src", "app")` names `src/app`); a changed file's
  name (`club-time.ts`, say);
  or a component a changed `.tsx` file exports. 782 candidates are reachable.
  A generic name alone did not count. The original notes name `page.tsx`;
  `migration.sql` was also excluded as a bare name. In a review check against
  `a5375e02c8`, `migration.sql` was the only changed basename found literally
  in any of the 14 excluded tests. No other generic-name list was retained.
- **Not reachable: 14.** Each reads only files the epic did not change, such
  as one fixed migration's SQL or `public/robots.txt`, and names no changed
  path, directory, file name or component:
  `scripts/ci/filter-suppressed-sarif.test.mjs`, and under
  `src/lib/__tests__/` `authoritative-fees-migration`, `backup-local`,
  `booking-guest-range-triggers`,
  `booking-member-night-guard-club-day-authority`,
  `booking-requests-noindex`, `image-derivatives`, `joining-fee-migration`,
  `lodge-arrive-depart-asymmetry`, `lodge-display-pack-bundle`,
  `member-money-database-shape`, `paid-confirmed-booking-status`,
  `public-content-annual-fees-migration` and `whakapapa-report`.

The list is wide because the diff is wide: 8,350 paths whose directories
include `src`, `src/lib`, `prisma` and `docs`, which most censuses name.

**How it was run.** In 16 batches of up to 50 files, in the order of the list
below, each with `pnpm run test:named <the batch's files>`. The environment
had the placeholder variables the project's `knip` check sets (for example a
`DATABASE_URL` pointing at a local database that was not running), with no
live service.

| Batch | Files | Files passed | Files skipped | Tests passed | Tests skipped | Failed |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 50 | 50 | 0 | 2,458 | 5 | 0 |
| 2 | 50 | 49 | 1 | 561 | 88 | 0 |
| 3 | 50 | 49 | 1 | 1,591 | 4 | 0 |
| 4 | 50 | 47 | 3 | 968 | 117 | 0 |
| 5 | 50 | 38 + 1 | 11 | 541 + 9 | 133 | 0 (note a) |
| 6 | 50 | 46 | 4 | 723 | 57 | 0 |
| 7 | 50 | 44 | 6 | 1,100 | 609 | 0 |
| 8 | 50 | 44 + 1 | 5 | 602 + 9 | 67 | 0 (note b) |
| 9 | 50 | 50 | 0 | 764 | 21 | 0 |
| 10 | 50 | 35 | 15 | 1,068 | 218 | 0 |
| 11 | 50 | 45 | 5 | 685 | 116 | 0 |
| 12 | 50 | 47 | 3 | 833 | 26 | 0 |
| 13 | 50 | 48 | 2 | 1,034 | 46 | 0 |
| 14 | 50 | 42 | 7 | 564 + 6 | 164 | 1 not finished (note c) |
| 15 | 50 | 43 | 7 | 350 | 86 | 0 |
| 16 | 32 | 28 | 4 | 1,499 | 30 | 0 |

**Totals.** 782 files: 707 passed, 74 skipped all their tests by their own
condition (the real-database suites skip without a running Postgres), and 1
did not finish. 15,365 tests passed and 1,787 were skipped. Counting each
test once, none failed on each file's final run. An unfinished file is not a pass.

Notes:

- (a) `src/lib/__tests__/booking-money-writer-census.test.ts`: its worker ran
  out of JavaScript heap in the batch. Run again alone with
  `NODE_OPTIONS=--max-old-space-size=3072`: 1 file, 9 tests passed.
- (b) `src/lib/__tests__/env-delivery-census.test.ts`: 9 tests failed with
  `spawnSync docker ENOENT`. The sandbox had no Docker Compose CLI; this
  census only renders the compose files. After installing the CLI it was run
  again alone: 30 of 30 passed. Batch 8's 602 already included 21 of those
  passes. The extra 9 replace the failures, so the file contributes 30, not 51.
- (c) `src/lib/__tests__/typecheck-project-coverage.test.ts` builds whole
  TypeScript programs and needs more than 3 GB of heap. It ran out of heap in
  the batch and again alone with a 3 GB heap (6 of its 15 tests had passed).
  Those six are inside batch 14's 570 and the overall total, counted once.
  As a cross-check at `27a93a5b13`, the other 49 files gave 568 passes and
  164 skips. Only `token-email-sender-census.test.ts` among those files had
  changed since the original run, adding four tests (568 minus 4 gives 564).
  The original sandbox had 4 GB in all, so it was not tried with more. It is a stated
  limit: PR CI's test shards run it.
- Before the batches were re-run with those variables set, the first two
  batches had also failed four files for environmental reasons
  (`DATABASE_URL must be set before creating PrismaClient`, and
  `jq: command not found`). With the variables set and `jq` installed, all
  four passed; the table shows those runs.

**Compared with the 21 named censuses.**

- **Named, not on the list: 5.** `admin-hub-route-parity`,
  `admin-palette-lodge-scoped-pages`, `admin-hub-menu-palette`,
  `admin-hubs-relocation-equivalence` and `admin-hub-menu` read nothing from
  disk. They test the registry and the menu through imports, so `pnpm run
  test:related` reaches them from a diff, and they are not from-disk censuses
  despite the name. They were run by name with the switcher tests below: 10
  files, 329 tests, all passed. All 5 were also probed in section 1.
- **On the list, not named: 766.** The other 16 named censuses are on the
  list. Beyond them it has 766 files: 666 more under `src/lib`, 24 under
  `src/components`, 23 under `src/app`, 4 under `src/test`, 1 under
  `src/config`, and 48 under `scripts/` (the CI, release, lint and
  agent-tooling suites that read the tree or the docs).

## 3. The role switcher: menu choices and the guards tested

The switcher (C14, PR #5016) saves the officer's chosen role in the
`admin-menu-role` cookie. At `27a93a5b13`, only one place
reads that cookie: `loadAdminSidebarMenu` in `src/lib/admin-sidebar-menu.ts`,
which picks the sidebar's hubs. The save route
(`src/app/api/admin/menu-role/route.ts`) sets or clears it and never reads it.
The census fails if another tracked non-test file under `src` names the
cookie or imports the switcher at run time, or a listed file stops qualifying.
Its limits: it reads the tracked files under `src` and skips test files; it
catches a file that imports the switcher module, and a module that re-exports
the cookie name (which must then be listed), but not a file that takes the
name from such a module; it does not see a cookie name built at run time, a
dynamic import whose path is not a plain string, or code that reads every
cookie and matches by pattern; and an untracked file is not seen locally,
while CI sees every tracked file.

**Before this PR, no test checked a guard's answer with the cookie set.**
`e2e/admin-hubs.spec.ts`, "an officer with two roles switches between their
menus", already selected Content Manager and checked that Payments remained
in the palette after refresh. That is browser evidence for a valid choice,
not an assertion on a guard's answer. The spec was read, not rerun here.

| Cookie value | Menu changes (or falls back to all the officer's roles) | `requireAdmin` and `guardAdminLayout` for a bookings-only officer at `27a93a5b13` |
| --- | --- | --- |
| Valid (a role the officer holds) | `src/lib/__tests__/admin-menu-role.test.ts`, "shows the chosen role's hubs, and a custom role under its own label" | `src/lib/__tests__/session-guards.test.ts`, "menu-role cookie for a bookings-only officer (#4815) > valid: a role the officer holds: finance edit is refused and bookings edit admitted" |
| Stale (a role the officer no longer holds) | `admin-menu-role.test.ts`, "keeps the union for a stale, forged or empty cookie" (`ADMIN_CONTENT`) | same block, "stale: a role the officer no longer holds: …" |
| Another member's role | `admin-menu-role.test.ts`, "keeps the union for a stale, forged or empty cookie": the parser refuses a role not in the officer's own list (`parseMenuRoleCookie("ADMIN_CONTENT", ["FINANCE_ADMIN"])` is null). From the cookie alone, another member's role and a stale role are the same input. | same block, "another member's role: …" (`FINANCE_ADMIN`) |
| Forged | `admin-menu-role.test.ts`, "keeps the union for a stale, forged or empty cookie" (`not-a-role`). A forged `ADMIN` follows the same path, because it is not one of a non-admin's roles, and has its own case, "keeps the union for a cookie holding Full Admin that the member does not hold". | same block, "forged: Full Admin: …" (`ADMIN`) |
| Malformed | `admin-menu-role.test.ts`, "keeps the union for a stale, forged or empty cookie" (`;;;`) | same block, "malformed: …" (`;;;`) |
| Absent | `admin-menu-role.test.ts`, "unions the menus when nothing is chosen, and drops roles that edit and view nothing", plus `undefined` and `""` in "keeps the union for a stale, forged or empty cookie" | same block, "absent: …" |

**Guard results at `27a93a5b13`.** For all six cases the mock supplied the
same value (or absence) through `cookies()` and the raw `cookie` header.
`requireAdmin` admitted bookings edit and any-admin, and returned 403 for
finance edit and Full Admin only, including with a forged `ADMIN` value.
`guardAdminLayout` admitted Bookings without Full Admin status and redirected
Club Identity. These cases did not exercise other personas, pages, permissions
or guards, including `finance-auth` and `finance-api-auth`.

**Original mutation check at `a5375e02c8`.** Change made, made `requireAdmin`
admit finance edit when the cookie held `FINANCE_ADMIN`; test that went red,
"… > another member's role: finance edit is refused and bookings edit
admitted" (`expected true to be false`); restored.

**The guard census at `a5375e02c8`.** `admin-menu-role-guard-census.test.ts` walks
the import graph of each of the eight guards and failed if the graph reached
the switcher module, or if the guard's own source named the cookie. It now
fails if any file in that graph names the cookie, with comments stripped: that
would read the preference without importing the module. Mutation check:
change made, `src/lib/access-roles.ts` (reached by five guards) gained an
export holding the cookie name; tests that went red, "src/lib/session-guards.ts
does not reach admin-menu-role" and the same test for
`admin-layout-guard.ts`, `admin-permissions.ts`, `finance-api-auth.ts` and
`finance-auth.ts`, each with `+ "src/lib/access-roles.ts"`; restored. Before
this PR that change passed the census.

**Whole-tree checks at `27a93a5b13`.** The same census uses `git ls-files -z src`
and checks non-test files against the definition (`src/lib/admin-menu-role.ts`),
reader and writer above. Two separate probes, each restored to a clean tree:

- Added a reader in `src/lib/menu-reader-probe.ts` with `git add -N`;
  "no unlisted file names the cookie or imports the switcher at run time"
  failed: expected `['src/lib/menu-reader-probe.ts']` to deeply equal `[]`.
  Removed the intent-to-add entry and the file.
- Removed the save route's switcher import and cookie references;
  "every listed file still touches it, so the list cannot go stale" failed:
  expected `[ Array(1) ]` to deeply equal `[]`, identifying
  `src/app/api/admin/menu-role/route.ts`. Reversed the edit.

**The save route** (`src/app/api/admin/menu-role/__tests__/route.test.ts`):
"refuses a role the member does not hold and sets nothing", "rejects a
malformed body", and "answers a body that is not JSON with the shared
invalid-JSON 400 (#5407)".

**Earlier review.** PR #5800's routing, redirects and security lens read the
switcher at `cfa356a38c` and found the cookie a preference with one reader.
That is #5800's own report, quoted on #4815, not re-checked here beyond the
reading above.

**Runs.** At `a5375e02c8`, `pnpm run test:named` on `admin-menu-role.test.ts`,
`session-guards.test.ts`, the save route's test,
`admin-menu-role-guard-census.test.ts` and `admin-sidebar-menu.test.ts`, with
the five named censuses that read nothing from disk: 10 files, 329 tests, all
passed. At `27a93a5b13`, after restoring both probes, the five switcher and
guard files alone passed all 109 tests by name.

## Appendix: the section 2 list, by batch

Each batch was run as `pnpm run test:named` followed by its files, in this order.

<details><summary>Batch 1: 50 files</summary>

- `scripts/__tests__/agent-context.test.ts`
- `scripts/__tests__/file-size-budget.test.ts`
- `scripts/__tests__/main-push-budget.test.ts`
- `scripts/__tests__/quality-report.test.ts`
- `scripts/__tests__/same-release-expand-contract.test.ts`
- `scripts/__tests__/vitest-temp-sweep.test.ts`
- `scripts/agent-hooks/agent-hooks.test.mjs`
- `scripts/audit/fragility.test.mjs`
- `scripts/backup-restore-drill.test.ts`
- `scripts/ci/audit-dependencies.test.mjs`
- `scripts/ci/change-scope.test.mjs`
- `scripts/ci/check-allow-builds.test.mjs`
- `scripts/ci/check-doc-index-integrity.test.mjs`
- `scripts/ci/check-parked-clock.test.ts`
- `scripts/ci/check-pr-changelog-fragment.test.mjs`
- `scripts/ci/check-pr-commit-identity.test.ts`
- `scripts/ci/check-pr-concurrency-declaration.test.mjs`
- `scripts/ci/check-pr-deploy-fragment.test.mjs`
- `scripts/ci/check-pr-plan-deviation.test.mjs`
- `scripts/ci/check-pr-size.test.mjs`
- `scripts/ci/check-workflow-suite-checkout-depth.test.mjs`
- `scripts/ci/commit-identity-hook.test.ts`
- `scripts/ci/dependency-mitigation.test.mjs`
- `scripts/ci/e2e-image-skips-typecheck.test.ts`
- `scripts/ci/e2e-scope.test.mjs`
- `scripts/ci/e2e-spec-census.test.ts`
- `scripts/ci/e2e-spec-shard.test.mjs`
- `scripts/ci/gitleaks-pr-range.test.ts`
- `scripts/ci/main-push-superseded-runs.test.ts`
- `scripts/ci/money-test-ratchet.test.ts`
- `scripts/ci/playwright-config-loading.test.ts`
- `scripts/ci/postgres-client-from-service.test.ts`
- `scripts/ci/pr-body-file.test.mjs`
- `scripts/ci/realdb-cold-timings.test.mjs`
- `scripts/ci/render-epic-sync-pr-body.test.mjs`
- `scripts/ci/require-test-shards.test.mjs`
- `scripts/ci/resolve-main-push-base.test.ts`
- `scripts/ci/run-fast-censuses.test.mjs`
- `scripts/ci/server-only-boundary-selftest.test.mjs`
- `scripts/ci/summarise-playwright-flaky.test.ts`
- `scripts/ci/wait-for-run-artifacts.test.mjs`
- `scripts/eslint/design-system.test.mjs`
- `scripts/eslint/ratchet.test.mjs`
- `scripts/lib/is-main-module.test.ts`
- `scripts/release/compile-changelog.test.mjs`
- `scripts/release/cut-release.test.mjs`
- `scripts/remove-worktree.test.mjs`
- `scripts/status-board.test.mjs`
- `src/app/(admin)/admin/__tests__/admin-load-error-census.test.ts`
- `src/app/(admin)/admin/booking-desk/book/__tests__/issue-2779-save-as-draft-explainer.test.ts`

</details>

<details><summary>Batch 2: 50 files</summary>

- `src/app/(admin)/admin/booking-desk/book/__tests__/issue-2929-invoice-email-dialog-copy.test.ts`
- `src/app/(admin)/admin/lodge-ops/display/__tests__/display-terminology.test.tsx`
- `src/app/(admin)/admin/lodge-ops/display/reference/reference-page.test.tsx`
- `src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodge-form.test.ts`
- `src/app/(admin)/admin/membership/members/_components/__tests__/member-filter-toolbar-real-select.test.tsx`
- `src/app/(admin)/admin/system/health/_components/__tests__/email-deliverability-section.test.tsx`
- `src/app/(authenticated)/bookings/[id]/__tests__/arrival-instructions-consent-gate.test.ts`
- `src/app/(authenticated)/bookings/[id]/__tests__/booking-message-merge-data-contract.test.ts`
- `src/app/(authenticated)/bookings/[id]/__tests__/issue-2779-draft-pickup-card.test.ts`
- `src/app/(authenticated)/bookings/[id]/__tests__/owner-cancel-notice.test.tsx`
- `src/app/(authenticated)/bookings/[id]/__tests__/saved-card-provenance-contract.test.ts`
- `src/app/(website)/[...slug]/__tests__/static-cms-render-mode.test.ts`
- `src/app/__tests__/member-public-club-time-convergence.test.ts`
- `src/app/__tests__/member-route-titles.test.ts`
- `src/app/__tests__/unmatched-url-status.test.ts`
- `src/app/api/admin/payments/manual-refund-tasks/__tests__/reopen-route.test.ts`
- `src/app/api/admin/payments/manual-refund-tasks/__tests__/resolve-route.test.ts`
- `src/app/api/bookings/[id]/__tests__/modify-quote-figures-census.test.ts`
- `src/app/api/bookings/[id]/__tests__/modify-quote-planner-stay-range-parity.test.ts`
- `src/app/api/bookings/__tests__/rooms-unscoped-mode-has-no-internal-caller.test.ts`
- `src/app/display/__tests__/display-pack-templates.test.tsx`
- `src/components/__tests__/additional-payment-card-gate.test.ts`
- `src/components/__tests__/admin-sidebar-club-time.test.tsx`
- `src/components/__tests__/booking-no-emails-ui-contract.test.ts`
- `src/components/__tests__/client-server-only-boundary.test.ts`
- `src/components/__tests__/club-format-provider-mount-census.test.tsx`
- `src/components/__tests__/club-season-provider.test.tsx`
- `src/components/__tests__/club-time-provider-mount-census.test.tsx`
- `src/components/__tests__/hosting-coverage-linked-move-ui-contract.test.ts`
- `src/components/__tests__/hosting-coverage-override-ui-contract.test.ts`
- `src/components/__tests__/previous-payment-refunding-notice.test.tsx`
- `src/components/__tests__/stripe-elements-secret-binding.test.ts`
- `src/components/__tests__/website-footer-shell-slug.test.tsx`
- `src/components/admin/__tests__/anthropic-api-key-card.test.tsx`
- `src/components/admin/__tests__/booking-additional-payment-panel.test.tsx`
- `src/components/admin/__tests__/dataset-reset-contract.test.ts`
- `src/components/admin/__tests__/member-status-opening.test.tsx`
- `src/components/admin/__tests__/view-only-banner-contract.test.ts`
- `src/components/admin/integration-wizard/__tests__/wizard-step-save-reporting.test.ts`
- `src/components/edit-booking/__tests__/effect-registration-order.test.ts`
- `src/components/edit-booking/__tests__/notify-member-stays-in-the-policed-file.test.ts`
- `src/components/ui/__tests__/card-title-classification-census.test.ts`
- `src/components/ui/__tests__/card-title-heading-contract.test.ts`
- `src/components/ui/__tests__/field-hint.test.tsx`
- `src/components/ui/__tests__/placeholder-styling-contract.test.ts`
- `src/config/__tests__/hut-leader-plural-census.test.ts`
- `src/lib/__tests__/additional-ask-intent-type-census.test.ts`
- `src/lib/__tests__/additional-ask-reduction.realdb.test.ts`
- `src/lib/__tests__/additional-capture-receipt-realdb-wiring.test.ts`
- `src/lib/__tests__/additive-artifact-fragments.test.ts`

</details>

<details><summary>Batch 3: 50 files</summary>

- `src/lib/__tests__/admin-alert-db-outage.realdb.test.ts`
- `src/lib/__tests__/admin-alert-once-census.test.ts`
- `src/lib/__tests__/admin-alert-once-replayable.test.ts`
- `src/lib/__tests__/admin-alert-once-sweep.test.ts`
- `src/lib/__tests__/admin-alert-spool.test.ts`
- `src/lib/__tests__/admin-attention-primitive-contract.test.ts`
- `src/lib/__tests__/admin-bed-allocation.test.ts`
- `src/lib/__tests__/admin-booking-mark-paid-route.test.ts`
- `src/lib/__tests__/admin-booking-requests-path.test.ts`
- `src/lib/__tests__/admin-bookings-consent-chips.test.tsx`
- `src/lib/__tests__/admin-failed-response-json-census.test.ts`
- `src/lib/__tests__/admin-feature-search-index.test.ts`
- `src/lib/__tests__/admin-hub-card-titles.test.ts`
- `src/lib/__tests__/admin-hubs-active-link.test.ts`
- `src/lib/__tests__/admin-hubs-registry.test.ts`
- `src/lib/__tests__/admin-image-manager-derivatives.test.ts`
- `src/lib/__tests__/admin-image-manager-directories-route.test.ts`
- `src/lib/__tests__/admin-image-manager-upload-route.test.ts`
- `src/lib/__tests__/admin-layout-guard-adoption.test.ts`
- `src/lib/__tests__/admin-menu-path.test.ts`
- `src/lib/__tests__/admin-menu-role-guard-census.test.ts`
- `src/lib/__tests__/admin-modules-api.test.ts`
- `src/lib/__tests__/admin-moved-page-literals.test.ts`
- `src/lib/__tests__/admin-page-headings.test.ts`
- `src/lib/__tests__/admin-page-revalidation.test.ts`
- `src/lib/__tests__/admin-permissions.test.ts`
- `src/lib/__tests__/admin-preview-authorization.test.ts`
- `src/lib/__tests__/admin-preview-page-census.test.ts`
- `src/lib/__tests__/admin-preview-write-census.test.ts`
- `src/lib/__tests__/admin-queue-pagination-census.test.ts`
- `src/lib/__tests__/admin-reports-route.test.ts`
- `src/lib/__tests__/admin-return-to-waitlist-route.test.ts`
- `src/lib/__tests__/admin-route-area-matrix.test.ts`
- `src/lib/__tests__/admin-route-authorization-proof.test.ts`
- `src/lib/__tests__/admin-route-map-drift.test.ts`
- `src/lib/__tests__/admin-url-census.test.ts`
- `src/lib/__tests__/admin-work-queue-census.test.ts`
- `src/lib/__tests__/adult-member-hosting-call-sites.test.ts`
- `src/lib/__tests__/adult-member-hosting-coverage-lock.test.ts`
- `src/lib/__tests__/adult-member-hosting-coverage-migration.test.ts`
- `src/lib/__tests__/adult-member-hosting-deletion-barrier.test.ts`
- `src/lib/__tests__/adult-member-hosting-group-trip-cover.test.ts`
- `src/lib/__tests__/adult-member-hosting-group-trip-reconciliation.test.ts`
- `src/lib/__tests__/adult-member-hosting-policy.test.ts`
- `src/lib/__tests__/adult-member-hosting-queue-participants.test.ts`
- `src/lib/__tests__/adult-member-hosting-retry-boundaries.test.ts`
- `src/lib/__tests__/adult-member-hosting-review.test.ts`
- `src/lib/__tests__/advisory-lock-guard.test.ts`
- `src/lib/__tests__/advisory-lock-isolation-census.test.ts`
- `src/lib/__tests__/age-tier-reference-date-contract.test.ts`

</details>

<details><summary>Batch 4: 50 files</summary>

- `src/lib/__tests__/age-tier-settings.test.ts`
- `src/lib/__tests__/age-tier-writers-reconcile-census.test.ts`
- `src/lib/__tests__/agent-workflow-contract.test.ts`
- `src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts`
- `src/lib/__tests__/ai-diagnostics-usage.test.ts`
- `src/lib/__tests__/amount-field-wording-census.test.ts`
- `src/lib/__tests__/amount-owed-one-home.test.ts`
- `src/lib/__tests__/analytics-settings.test.ts`
- `src/lib/__tests__/anthropic-sdk-importers.test.ts`
- `src/lib/__tests__/api-club-time-convergence.test.ts`
- `src/lib/__tests__/api-error-message-census.test.ts`
- `src/lib/__tests__/api-error-response-contract.test.ts`
- `src/lib/__tests__/api-route-boundaries.test.ts`
- `src/lib/__tests__/app-currency-import-census.test.ts`
- `src/lib/__tests__/app-origin-env-read-guard.test.ts`
- `src/lib/__tests__/app-theme-layout-contract.test.ts`
- `src/lib/__tests__/app-version-census.test.ts`
- `src/lib/__tests__/appeal-card-refund-in-flight-cap.realdb.test.ts`
- `src/lib/__tests__/asset-url-404.test.ts`
- `src/lib/__tests__/audit-archive-columns.test.ts`
- `src/lib/__tests__/audit-legacy-filter-exact-prefix.test.ts`
- `src/lib/__tests__/audit-retention-class-census.test.ts`
- `src/lib/__tests__/audit-writer-census.test.ts`
- `src/lib/__tests__/auth-secret-census.test.ts`
- `src/lib/__tests__/awaiting-review-release-one-writer.test.ts`
- `src/lib/__tests__/backup-dump.test.ts`
- `src/lib/__tests__/backup-restore-validation.test.ts`
- `src/lib/__tests__/backup-spool-storage.test.ts`
- `src/lib/__tests__/backup.test.ts`
- `src/lib/__tests__/bed-allocation-audit-category-backfill.test.ts`
- `src/lib/__tests__/bed-allocation-board-move.test.ts`
- `src/lib/__tests__/bed-allocation-drag-overlay-geometry-contract.test.ts`
- `src/lib/__tests__/bed-allocation-lock-topology-contract.test.ts`
- `src/lib/__tests__/bed-allocation.test.ts`
- `src/lib/__tests__/blue-green-ledger-lint.test.ts`
- `src/lib/__tests__/blue-green-ledger-named-controls.test.ts`
- `src/lib/__tests__/booking-batch-modification-other-lodge-quote-priced.test.ts`
- `src/lib/__tests__/booking-calendar-lodge-not-set-up.test.tsx`
- `src/lib/__tests__/booking-cash-evidence.realdb.test.ts`
- `src/lib/__tests__/booking-change-request-execution-realdb-wiring.test.ts`
- `src/lib/__tests__/booking-change-request-promo-correction.realdb.test.ts`
- `src/lib/__tests__/booking-confirmed-credit-email.test.ts`
- `src/lib/__tests__/booking-confirmed-payment-due-credit-email.test.ts`
- `src/lib/__tests__/booking-confirmed-plain-text-send.test.ts`
- `src/lib/__tests__/booking-create-past-dates.test.ts`
- `src/lib/__tests__/booking-create-requires-lodge.test.ts`
- `src/lib/__tests__/booking-edit-eligibility-one-home.test.ts`
- `src/lib/__tests__/booking-email-retry-authority-migration.test.ts`
- `src/lib/__tests__/booking-exception-reviewed-proposal-guards.test.ts`
- `src/lib/__tests__/booking-final-price-one-home.test.ts`

</details>

<details><summary>Batch 5: 50 files</summary>

- `src/lib/__tests__/booking-financial-history-census.test.ts`
- `src/lib/__tests__/booking-financial-history.realdb.test.ts`
- `src/lib/__tests__/booking-guest-consent-authority.test.ts`
- `src/lib/__tests__/booking-guest-document-order-census.test.ts`
- `src/lib/__tests__/booking-guest-night-adjustment-census.test.ts`
- `src/lib/__tests__/booking-guest-night-price-source-census.test.ts`
- `src/lib/__tests__/booking-guest-night-price-source.test.ts`
- `src/lib/__tests__/booking-guest-profile-gates.test.ts`
- `src/lib/__tests__/booking-guest-stay-ranges-contract.test.ts`
- `src/lib/__tests__/booking-guest-stay-ranges-sparse.test.ts`
- `src/lib/__tests__/booking-invoice-sync-admin-only.test.ts`
- `src/lib/__tests__/booking-ledger-append-only-census.test.ts`
- `src/lib/__tests__/booking-ledger-back-post.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-cancellation.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-cancellation.test.ts`
- `src/lib/__tests__/booking-ledger-census.test.ts`
- `src/lib/__tests__/booking-ledger-confirmation-sync.test.ts`
- `src/lib/__tests__/booking-ledger-credit-writers.test.ts`
- `src/lib/__tests__/booking-ledger-group-settlement-sync.test.ts`
- `src/lib/__tests__/booking-ledger-group-settlement.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-history-seed.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-journal.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-modification-sync.test.ts`
- `src/lib/__tests__/booking-ledger-modification.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-pending-charge.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-projection-census-reviews.realdb.test.ts`
- `src/lib/__tests__/booking-ledger-realdb-wiring.test.ts`
- `src/lib/__tests__/booking-linked-date-move-service.test.ts`
- `src/lib/__tests__/booking-message-render-surfaces-contract.test.ts`
- `src/lib/__tests__/booking-modified-email-money.test.ts`
- `src/lib/__tests__/booking-money-build-up-reader-census.test.ts`
- `src/lib/__tests__/booking-money-writer-census.test.ts`
- `src/lib/__tests__/booking-other-lodge-rate.test.ts`
- `src/lib/__tests__/booking-own-amount-owed-one-home.test.ts`
- `src/lib/__tests__/booking-owner-census.test.ts`
- `src/lib/__tests__/booking-payment-taken-census.test.ts`
- `src/lib/__tests__/booking-policy-exception-foundation.test.ts`
- `src/lib/__tests__/booking-request-version-fence-contracts.test.ts`
- `src/lib/__tests__/booking-requests-capacity-injection.test.tsx`
- `src/lib/__tests__/booking-review.test.ts`
- `src/lib/__tests__/booking-sale-status-writer-census.test.ts`
- `src/lib/__tests__/booking-timing-settings.test.ts`
- `src/lib/__tests__/brand-color-source-contract.test.ts`
- `src/lib/__tests__/breached-password.test.ts`
- `src/lib/__tests__/browser-sentry-runtime-census.test.ts`
- `src/lib/__tests__/calendar-diagnostic-script-contract.test.ts`
- `src/lib/__tests__/cancel-hand-back-reopen-cap.realdb.test.ts`
- `src/lib/__tests__/cancellation-policy-client-contract.test.ts`
- `src/lib/__tests__/cancelled-booking-promo-release-census.test.ts`
- `src/lib/__tests__/cancelled-booking-promo-release.realdb.test.ts`

</details>

<details><summary>Batch 6: 50 files</summary>

- `src/lib/__tests__/capacity-full-nights.test.ts`
- `src/lib/__tests__/capacity.test.ts`
- `src/lib/__tests__/capture-receipt-manifest.realdb.test.ts`
- `src/lib/__tests__/card-refund-dead-row-repair-realdb-wiring.test.ts`
- `src/lib/__tests__/card-refund-dead-row-repair.realdb.test.ts`
- `src/lib/__tests__/card-refund-developer-census.test.ts`
- `src/lib/__tests__/card-refund-group-settle-realdb-wiring.test.ts`
- `src/lib/__tests__/card-refund-mirror-realdb-wiring.test.ts`
- `src/lib/__tests__/card-refund-obligation-census.test.ts`
- `src/lib/__tests__/card-refund-other-booking-census.test.ts`
- `src/lib/__tests__/card-refund-owed-tie-order-realdb-wiring.test.ts`
- `src/lib/__tests__/card-refund-reversal-readers.test.ts`
- `src/lib/__tests__/census-timeout-coverage.test.ts`
- `src/lib/__tests__/cents-display-guard.test.ts`
- `src/lib/__tests__/changelog-fragment-shape.test.ts`
- `src/lib/__tests__/cli-server-only-reach-census.test.ts`
- `src/lib/__tests__/client-ip-audit-routes.test.ts`
- `src/lib/__tests__/client-ip-header-guard.test.ts`
- `src/lib/__tests__/client-server-boundary-census.test.ts`
- `src/lib/__tests__/club-download-filename.test.ts`
- `src/lib/__tests__/club-format-copy.test.ts`
- `src/lib/__tests__/club-format-kernel.test.ts`
- `src/lib/__tests__/club-format-required-guard.test.ts`
- `src/lib/__tests__/club-format.test.ts`
- `src/lib/__tests__/club-module-settings-select-guard.test.ts`
- `src/lib/__tests__/club-module-settings-writer-census.test.ts`
- `src/lib/__tests__/club-post-mirror.test.ts`
- `src/lib/__tests__/club-tax-schedule-booking.realdb.test.ts`
- `src/lib/__tests__/club-tax-settings-one-writer-census.test.ts`
- `src/lib/__tests__/club-tax-settings.test.ts`
- `src/lib/__tests__/club-time-boundary-guard.test.ts`
- `src/lib/__tests__/club-time-escape-hatch-census.test.ts`
- `src/lib/__tests__/club-time-zone-backfill.test.ts`
- `src/lib/__tests__/club-time-zone-env-agreement.test.ts`
- `src/lib/__tests__/codeowners-census.test.ts`
- `src/lib/__tests__/comms-portal-module.test.ts`
- `src/lib/__tests__/completed-redelivery-deploy-note.test.ts`
- `src/lib/__tests__/completed-redelivery-realdb-wiring.test.ts`
- `src/lib/__tests__/completed-redelivery.realdb.test.ts`
- `src/lib/__tests__/compose-published-port-binding.test.ts`
- `src/lib/__tests__/config-transfer-booking-policies.test.ts`
- `src/lib/__tests__/config-transfer-cleaned-literals.test.ts`
- `src/lib/__tests__/config-transfer-club-settings.test.ts`
- `src/lib/__tests__/config-transfer-singleton-models.test.ts`
- `src/lib/__tests__/config-transfer-subscription-categories.test.ts`
- `src/lib/__tests__/configuration-security.test.ts`
- `src/lib/__tests__/connection-shape-modules.test.ts`
- `src/lib/__tests__/contextual-help.test.ts`
- `src/lib/__tests__/coverage-matrix-areas.test.ts`
- `src/lib/__tests__/credential-actor-census.test.ts`

</details>

<details><summary>Batch 7: 50 files</summary>

- `src/lib/__tests__/credential-blast-radius-docs-contract.test.ts`
- `src/lib/__tests__/credit-covered-confirmation.realdb.test.ts`
- `src/lib/__tests__/credit-lot-use-order-census.test.ts`
- `src/lib/__tests__/credit-only-card-allocation.realdb.test.ts`
- `src/lib/__tests__/credit-paid-reduction.realdb.test.ts`
- `src/lib/__tests__/credit-release-merge-realdb-wiring.test.ts`
- `src/lib/__tests__/cron-job-name-literals.test.ts`
- `src/lib/__tests__/cron-recording-health-contract.test.ts`
- `src/lib/__tests__/cron-token-prune-contract.test.ts`
- `src/lib/__tests__/cross-lodge-waitlist-create.test.ts`
- `src/lib/__tests__/cross-lodge-waitlist-processor.test.ts`
- `src/lib/__tests__/csp-proxy.test.ts`
- `src/lib/__tests__/custodian-write-path-contract.test.ts`
- `src/lib/__tests__/data-migration-verification-gate.test.ts`
- `src/lib/__tests__/data-migration-verification.realdb.test.ts`
- `src/lib/__tests__/database-roles-password-charset.test.ts`
- `src/lib/__tests__/database-roles.realdb.test.ts`
- `src/lib/__tests__/database-roles.test.ts`
- `src/lib/__tests__/date-only-encoding-guard.test.ts`
- `src/lib/__tests__/date-only-schema.test.ts`
- `src/lib/__tests__/deleted-account-predicate-census.test.ts`
- `src/lib/__tests__/deleted-booking-refusal-callers.test.ts`
- `src/lib/__tests__/demo-seed-exits.test.ts`
- `src/lib/__tests__/deploy-ai-diagnostics-role-script-contract.test.ts`
- `src/lib/__tests__/deploy-caddy-image-script-contract.test.ts`
- `src/lib/__tests__/deploy-compose-environment-value.test.ts`
- `src/lib/__tests__/deploy-cron-registration-patterns.test.ts`
- `src/lib/__tests__/deploy-database-roles-script-contract.test.ts`
- `src/lib/__tests__/deploy-email-transport-env-contract.test.ts`
- `src/lib/__tests__/deploy-environment-role-contract.test.ts`
- `src/lib/__tests__/deploy-gate-env-shell-precedence-contract.test.ts`
- `src/lib/__tests__/deploy-integrity-guards-script-contract.test.ts`
- `src/lib/__tests__/deploy-release-tag-guard-script-contract.test.ts`
- `src/lib/__tests__/deploy-runtime-status-retry-script-contract.test.ts`
- `src/lib/__tests__/deploy-service-image-resolution.test.ts`
- `src/lib/__tests__/deploy-warmup-gate-script-contract.test.ts`
- `src/lib/__tests__/deploy-windowed-migration-drain-contract.test.ts`
- `src/lib/__tests__/deployment-image-contracts.test.ts`
- `src/lib/__tests__/deposit-settle.realdb.test.ts`
- `src/lib/__tests__/destructive-contrast-contract.test.ts`
- `src/lib/__tests__/display-builder-csp-static.test.ts`
- `src/lib/__tests__/dispute-loss-hand-backs.realdb.test.ts`
- `src/lib/__tests__/doomed-column-select-guard.test.ts`
- `src/lib/__tests__/e2e-auth-login.test.ts`
- `src/lib/__tests__/e2e-booking-create-isolation.test.ts`
- `src/lib/__tests__/e2e-calendar-navigation.test.ts`
- `src/lib/__tests__/e2e-club-day-boundary.test.ts`
- `src/lib/__tests__/e2e-club-day-census.test.ts`
- `src/lib/__tests__/e2e-retroactive-stay-dates.test.ts`
- `src/lib/__tests__/e2e-server-only-reach-census.test.ts`

</details>

<details><summary>Batch 8: 50 files</summary>

- `src/lib/__tests__/e2e-stay-window-disjointness.test.ts`
- `src/lib/__tests__/e2e-stay-window-fixture-nights.test.ts`
- `src/lib/__tests__/edge-frame-options-static.test.ts`
- `src/lib/__tests__/edit-auto-pricing-doors.realdb.test.ts`
- `src/lib/__tests__/edit-refund-hand-back-readers-census.test.ts`
- `src/lib/__tests__/email-block-list-neutral-names-census.test.ts`
- `src/lib/__tests__/email-delivery-boundary-census.test.ts`
- `src/lib/__tests__/email-log-provider-message-id-migration.test.ts`
- `src/lib/__tests__/email-message-annotation-strip.test.ts`
- `src/lib/__tests__/email-render-equivalence.test.ts`
- `src/lib/__tests__/email-render-gate-contract.test.ts`
- `src/lib/__tests__/email-settings-panel-static.test.ts`
- `src/lib/__tests__/ended-booking-ask-mint-realdb-wiring.test.ts`
- `src/lib/__tests__/env-delivery-census.test.ts`
- `src/lib/__tests__/environment-role-inference-census.test.ts`
- `src/lib/__tests__/environment-role-no-elevation.test.ts`
- `src/lib/__tests__/exclusivity-request-write-sites.test.ts`
- `src/lib/__tests__/factor-change-proof-census.test.ts`
- `src/lib/__tests__/family-group-role-retirement.test.ts`
- `src/lib/__tests__/family-link-billing-isolation.test.ts`
- `src/lib/__tests__/feature-navigation.test.ts`
- `src/lib/__tests__/final-a11y-presentation-contract.test.ts`
- `src/lib/__tests__/finance-dashboard-routes.test.ts`
- `src/lib/__tests__/finished-stay-correction-call-sites.test.ts`
- `src/lib/__tests__/first-bootstrap-environment-role.test.ts`
- `src/lib/__tests__/first-install-seed-contract.test.ts`
- `src/lib/__tests__/food-order-module.test.ts`
- `src/lib/__tests__/frozen-test-clock.test.ts`
- `src/lib/__tests__/goodwill-write-off-account.test.ts`
- `src/lib/__tests__/google-module-readiness.test.ts`
- `src/lib/__tests__/group-booking.test.ts`
- `src/lib/__tests__/group-discount-edit-switch-census.test.ts`
- `src/lib/__tests__/group-settlement-invoice-binding-realdb-wiring.test.ts`
- `src/lib/__tests__/guest-acceptance-reprice-settlement.test.ts`
- `src/lib/__tests__/guest-stay-expansion-census.test.ts`
- `src/lib/__tests__/hand-back-dismiss-reasons.realdb.test.ts`
- `src/lib/__tests__/historical-audit-category-backfill.test.ts`
- `src/lib/__tests__/hosting-coverage-incident-cause-expand.test.ts`
- `src/lib/__tests__/hub-landing-routes.test.ts`
- `src/lib/__tests__/hut-leader-assignment-source-immutability-census.test.ts`
- `src/lib/__tests__/hut-leader-night-cover-census.test.ts`
- `src/lib/__tests__/ib-group-child-hand-back-realdb-wiring.test.ts`
- `src/lib/__tests__/ib-group-child-hand-back.realdb.test.ts`
- `src/lib/__tests__/ib-unlinked-fee-ask-realdb-wiring.test.ts`
- `src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts`
- `src/lib/__tests__/ib-unlinked-guest-add-ask.realdb.test.ts`
- `src/lib/__tests__/identity-ordering-census.test.ts`
- `src/lib/__tests__/in-progress-edit-sold-price-census.test.ts`
- `src/lib/__tests__/induction.test.ts`
- `src/lib/__tests__/instruction-heading-styles-census.test.ts`

</details>

<details><summary>Batch 9: 50 files</summary>

- `src/lib/__tests__/instrumentation-hooks.test.ts`
- `src/lib/__tests__/internet-banking-payment-cron.test.ts`
- `src/lib/__tests__/isr-page-cache-behaviour.test.ts`
- `src/lib/__tests__/issue-2265-booking-create-money-parity.test.ts`
- `src/lib/__tests__/issue-2265-credit-election-service.test.ts`
- `src/lib/__tests__/issue-2266-edit-credit-policy.test.ts`
- `src/lib/__tests__/issue-2779-member-guide-lockstep.test.ts`
- `src/lib/__tests__/issued-primary-xero-invoice-one-home.test.ts`
- `src/lib/__tests__/jsx-text-escape-guard.test.ts`
- `src/lib/__tests__/kept-settle-queued-cancel-realdb-wiring.test.ts`
- `src/lib/__tests__/kiosk-group-trip-privacy.test.ts`
- `src/lib/__tests__/kiosk-token-contract.test.ts`
- `src/lib/__tests__/late-capture-approval-refund-race-realdb-wiring.test.ts`
- `src/lib/__tests__/late-capture-card-refund-note-cap-realdb-wiring.test.ts`
- `src/lib/__tests__/late-capture-decision-provenance.test.ts`
- `src/lib/__tests__/late-capture-hand-back-race-realdb-wiring.test.ts`
- `src/lib/__tests__/late-capture-own-charge-refund-realdb-wiring.test.ts`
- `src/lib/__tests__/late-capture-record-recovery-realdb-wiring.test.ts`
- `src/lib/__tests__/late-notice-change-fee-census.test.ts`
- `src/lib/__tests__/ledger-insertion-seq-realdb-wiring.test.ts`
- `src/lib/__tests__/ledger-row-order-census.test.ts`
- `src/lib/__tests__/legacy-route-cookies-static.test.ts`
- `src/lib/__tests__/lifecycle-door-payment-transactions-census.test.ts`
- `src/lib/__tests__/line-break-refinement-census.test.ts`
- `src/lib/__tests__/load-harness-contract.test.ts`
- `src/lib/__tests__/load-stack-readouts.test.ts`
- `src/lib/__tests__/load-stay-window.test.ts`
- `src/lib/__tests__/load-stripe-stub.test.ts`
- `src/lib/__tests__/lock-bound-club-zone-outside-transaction.test.ts`
- `src/lib/__tests__/lock-held-export-census.test.ts`
- `src/lib/__tests__/lock1-transaction-budget-census.test.ts`
- `src/lib/__tests__/lodge-admission-lock-contract.test.ts`
- `src/lib/__tests__/lodge-booking-readiness.test.ts`
- `src/lib/__tests__/lodge-display-schema.test.ts`
- `src/lib/__tests__/lodge-display-state.test.ts`
- `src/lib/__tests__/lodge-effective-capacity.test.ts`
- `src/lib/__tests__/lodge-option-consumer-census.test.ts`
- `src/lib/__tests__/lodge-pin-session-idle-window.test.ts`
- `src/lib/__tests__/lodge-scope-committed-ownership.test.tsx`
- `src/lib/__tests__/manual-refund-task-constraints.test.ts`
- `src/lib/__tests__/manual-refund-task-creation-census.test.ts`
- `src/lib/__tests__/manual-reversal-retrying-cancel-realdb-wiring.test.ts`
- `src/lib/__tests__/mcp-content-images-actions.test.ts`
- `src/lib/__tests__/mcp-grant-lifecycle.test.ts`
- `src/lib/__tests__/mcp-guide-census.test.ts`
- `src/lib/__tests__/mcp-module-off.test.ts`
- `src/lib/__tests__/mcp-rate-limit-subject.test.ts`
- `src/lib/__tests__/mcp-record-derived-officer-reach.test.ts`
- `src/lib/__tests__/mcp-route-census.test.ts`
- `src/lib/__tests__/mcp-settings.test.ts`

</details>

<details><summary>Batch 10: 50 files</summary>

- `src/lib/__tests__/mcp-support-email-template-actions.test.ts`
- `src/lib/__tests__/member-credit.test.ts`
- `src/lib/__tests__/member-deactivation-writer-census.test.ts`
- `src/lib/__tests__/member-delete-officer-races.realdb.test.ts`
- `src/lib/__tests__/member-dietary-access-census.test.ts`
- `src/lib/__tests__/member-dietary-booking-lifecycle.test.ts`
- `src/lib/__tests__/member-erasure-no-xero-mutation-contract.test.ts`
- `src/lib/__tests__/member-facing-long-dates.test.ts`
- `src/lib/__tests__/member-guest-add-call-sites.test.ts`
- `src/lib/__tests__/member-guest-consent-service.test.ts`
- `src/lib/__tests__/member-guest-consent.test.ts`
- `src/lib/__tests__/member-guest-edit-path.test.ts`
- `src/lib/__tests__/member-guest-operational-presence.test.ts`
- `src/lib/__tests__/member-guest-widening.test.ts`
- `src/lib/__tests__/member-identity-age-surfaces.test.ts`
- `src/lib/__tests__/member-lifecycle-actions.test.ts`
- `src/lib/__tests__/member-lodge-roster-module.test.ts`
- `src/lib/__tests__/member-lodge-roster-privacy.test.ts`
- `src/lib/__tests__/member-merge-dmmf.test.ts`
- `src/lib/__tests__/member-merge-execute.test.ts`
- `src/lib/__tests__/member-merge-field-kinds.test.ts`
- `src/lib/__tests__/member-merge-officer-settle-races.realdb.test.ts`
- `src/lib/__tests__/member-merge-payment-row-races.realdb.test.ts`
- `src/lib/__tests__/member-merge-policy-exception-races.realdb.test.ts`
- `src/lib/__tests__/member-merge-residual-references.test.ts`
- `src/lib/__tests__/member-money-accounts.test.ts`
- `src/lib/__tests__/member-money-application-store.test.ts`
- `src/lib/__tests__/member-money-applications.realdb.test.ts`
- `src/lib/__tests__/member-money-applications.test.ts`
- `src/lib/__tests__/member-money-booking-charges.test.ts`
- `src/lib/__tests__/member-money-capture-writer-census.test.ts`
- `src/lib/__tests__/member-money-card-shortfall-late-refund.realdb.test.ts`
- `src/lib/__tests__/member-money-credit-caps.test.ts`
- `src/lib/__tests__/member-money-credit-doors.test.ts`
- `src/lib/__tests__/member-money-credit-plan.test.ts`
- `src/lib/__tests__/member-money-credit-restore.realdb.test.ts`
- `src/lib/__tests__/member-money-credit-writers.realdb.test.ts`
- `src/lib/__tests__/member-money-credit.realdb.test.ts`
- `src/lib/__tests__/member-money-export-combined-group.realdb.test.ts`
- `src/lib/__tests__/member-money-export-manifest.realdb.test.ts`
- `src/lib/__tests__/member-money-group-receipts.test.ts`
- `src/lib/__tests__/member-money-hand-backs.realdb.test.ts`
- `src/lib/__tests__/member-money-hand-backs.test.ts`
- `src/lib/__tests__/member-money-journal-writer-census.test.ts`
- `src/lib/__tests__/member-money-journal.realdb.test.ts`
- `src/lib/__tests__/member-money-pending-charges.test.ts`
- `src/lib/__tests__/member-money-plan.test.ts`
- `src/lib/__tests__/member-money-posting.realdb.test.ts`
- `src/lib/__tests__/member-money-receipts.realdb.test.ts`
- `src/lib/__tests__/member-money-receipts.test.ts`

</details>

<details><summary>Batch 11: 50 files</summary>

- `src/lib/__tests__/member-money-refund-appeal-merge.realdb.test.ts`
- `src/lib/__tests__/member-money-refunds.realdb.test.ts`
- `src/lib/__tests__/member-money-refunds.test.ts`
- `src/lib/__tests__/member-money-store.test.ts`
- `src/lib/__tests__/member-money-tax.test.ts`
- `src/lib/__tests__/member-parent-partner-exclusion-contract.test.ts`
- `src/lib/__tests__/member-parent-writer-census.test.ts`
- `src/lib/__tests__/member-photos-schema.test.ts`
- `src/lib/__tests__/member-sign-out.test.ts`
- `src/lib/__tests__/membership-cancellation-gate-contract.test.ts`
- `src/lib/__tests__/membership-charge-axis-census.test.ts`
- `src/lib/__tests__/membership-charge-family-live-index.test.ts`
- `src/lib/__tests__/membership-family-rebill-realdb-wiring.test.ts`
- `src/lib/__tests__/membership-subscription-charge-close-realdb-wiring.test.ts`
- `src/lib/__tests__/membership-type-policy.test.ts`
- `src/lib/__tests__/membership-types.test.ts`
- `src/lib/__tests__/migration-lock-timeout.realdb.test.ts`
- `src/lib/__tests__/migration-sql-transaction-control.test.ts`
- `src/lib/__tests__/minimum-stay-policy-trigger.realdb.test.ts`
- `src/lib/__tests__/missing-xero-invoices.test.ts`
- `src/lib/__tests__/modification-refund-prepersist.realdb.test.ts`
- `src/lib/__tests__/modification-refund-replay-reason.test.ts`
- `src/lib/__tests__/module-graph-census.test.ts`
- `src/lib/__tests__/modules-guide-settings-reference.test.ts`
- `src/lib/__tests__/money-input-component-guard.test.ts`
- `src/lib/__tests__/money-number-input-guard.test.ts`
- `src/lib/__tests__/money-seam-mock-census.test.ts`
- `src/lib/__tests__/newest-cancellation-reader-census.test.ts`
- `src/lib/__tests__/next-config-admin-hub-urls.test.ts`
- `src/lib/__tests__/next-config-skip-typecheck.test.ts`
- `src/lib/__tests__/night-occupancy-census.test.ts`
- `src/lib/__tests__/nominator-officer-wording-census.test.ts`
- `src/lib/__tests__/notify-choice-dialog-census.test.ts`
- `src/lib/__tests__/nz-today-date-only.test.tsx`
- `src/lib/__tests__/observability-bridge.test.ts`
- `src/lib/__tests__/observability.test.ts`
- `src/lib/__tests__/officer-two-factor-gate-callers.test.ts`
- `src/lib/__tests__/old-runtimes-stopped-ack-source-contract.test.ts`
- `src/lib/__tests__/operator-cents-message-census.test.ts`
- `src/lib/__tests__/ordinary-admin-lodge-scope-contract.test.ts`
- `src/lib/__tests__/organisation-reader-contract.test.ts`
- `src/lib/__tests__/organiser-child-refund-edit.test.ts`
- `src/lib/__tests__/organiser-child-refund-realdb-wiring.test.ts`
- `src/lib/__tests__/organiser-extra-doors.realdb.test.ts`
- `src/lib/__tests__/organiser-late-note-after-reset-realdb-wiring.test.ts`
- `src/lib/__tests__/organiser-run-claim-check-realdb-wiring.test.ts`
- `src/lib/__tests__/other-lodge-name-index-window.realdb.test.ts`
- `src/lib/__tests__/other-lodge-name-index-window.test.ts`
- `src/lib/__tests__/own-address-writer-census.test.ts`
- `src/lib/__tests__/own-live-refund-note-coverage-realdb-wiring.test.ts`

</details>

<details><summary>Batch 12: 50 files</summary>

- `src/lib/__tests__/package-manager-command-census.test.ts`
- `src/lib/__tests__/page-content-embeds.test.ts`
- `src/lib/__tests__/page-content-starter-backfill.test.ts`
- `src/lib/__tests__/page-route-patterns.test.ts`
- `src/lib/__tests__/partial-stay-edit-pricing.test.ts`
- `src/lib/__tests__/password-hash-writer-census.test.ts`
- `src/lib/__tests__/payment-link-expiry-club-zone.test.ts`
- `src/lib/__tests__/payment-lock-before-rebuild.realdb.test.ts`
- `src/lib/__tests__/payment-lock-before-rebuild.test.ts`
- `src/lib/__tests__/payment-recovery-completion-fence-census.test.ts`
- `src/lib/__tests__/payment-recovery-terminal-failure-census.test.ts`
- `src/lib/__tests__/payment-settler-writer-census.test.ts`
- `src/lib/__tests__/payment-transaction-status-list-guard.test.ts`
- `src/lib/__tests__/phase-a-bugfixes.test.ts`
- `src/lib/__tests__/phase-b1.test.ts`
- `src/lib/__tests__/phase-b2.test.ts`
- `src/lib/__tests__/phase-c1.test.ts`
- `src/lib/__tests__/phase6c-notifications.test.ts`
- `src/lib/__tests__/phase8-hut-leader-kiosk.test.ts`
- `src/lib/__tests__/placeholder-guest-name-reminders.test.ts`
- `src/lib/__tests__/post-commit-send-census.test.ts`
- `src/lib/__tests__/post-image-storage.test.ts`
- `src/lib/__tests__/primary-invoice-claim-call-sites.test.ts`
- `src/lib/__tests__/primary-invoice-edit-race-realdb-wiring.test.ts`
- `src/lib/__tests__/primary-invoice-manifest-combined-cover.realdb.test.ts`
- `src/lib/__tests__/print-light-palette-contract.test.ts`
- `src/lib/__tests__/prisma-exact-prefix-census.test.ts`
- `src/lib/__tests__/prisma-exact-prefix.test.ts`
- `src/lib/__tests__/prisma-p2002-census.test.ts`
- `src/lib/__tests__/privacy-recipient-census.test.ts`
- `src/lib/__tests__/privacy-retention-census.test.ts`
- `src/lib/__tests__/promo-change-not-applied.test.ts`
- `src/lib/__tests__/promo-reprice-cap-exclusion.test.ts`
- `src/lib/__tests__/promo-reprice-cap-partial.test.ts`
- `src/lib/__tests__/promo-zero-benefit-usage-caps.test.ts`
- `src/lib/__tests__/public-book-now-default-off-migration.test.ts`
- `src/lib/__tests__/public-content-invalidation-contract.test.ts`
- `src/lib/__tests__/public-layout-cache-writers.test.ts`
- `src/lib/__tests__/race-database-endpoint-wiring.test.ts`
- `src/lib/__tests__/race-protocol-ci-job.test.ts`
- `src/lib/__tests__/rate-bearing-membership-type-census.test.ts`
- `src/lib/__tests__/raw-css-secret-input-census.test.ts`
- `src/lib/__tests__/raw-sql-shape-guard.test.ts`
- `src/lib/__tests__/realdb-alert-window-reset.test.ts`
- `src/lib/__tests__/realdb-ci-coverage-census.test.ts`
- `src/lib/__tests__/realdb-file-serialisation.test.ts`
- `src/lib/__tests__/realdb-timeouts.test.ts`
- `src/lib/__tests__/redeem-promo-code-call-sites.test.ts`
- `src/lib/__tests__/refund-gap-prefilter-realdb-wiring.test.ts`
- `src/lib/__tests__/refund-note-manifest-race.realdb.test.ts`

</details>

<details><summary>Batch 13: 50 files</summary>

- `src/lib/__tests__/refund-note-snapshot-stamp-census.test.ts`
- `src/lib/__tests__/request-origin-census.test.ts`
- `src/lib/__tests__/require-admin-mock-forwarding-contract.test.ts`
- `src/lib/__tests__/reshaped-club-day-seams-contract.test.ts`
- `src/lib/__tests__/resolve-records-refund-note-realdb-wiring.test.ts`
- `src/lib/__tests__/resolved-voided-refund-note-coverage-realdb-wiring.test.ts`
- `src/lib/__tests__/retired-columns-ignored.test.ts`
- `src/lib/__tests__/retired-edit-review-screens-census.test.ts`
- `src/lib/__tests__/review-findings-contracts.test.ts`
- `src/lib/__tests__/review-give-back-marker.test.ts`
- `src/lib/__tests__/roster-lock-contract.test.ts`
- `src/lib/__tests__/roster-operational-day-eligibility.test.ts`
- `src/lib/__tests__/route-group-boundaries.test.ts`
- `src/lib/__tests__/saved-card-async-capture-adopt-realdb-wiring.test.ts`
- `src/lib/__tests__/saved-card-async-capture-adopt.realdb.test.ts`
- `src/lib/__tests__/saved-card-charge-attempt.test.ts`
- `src/lib/__tests__/saved-card-charge-worth-realdb-wiring.test.ts`
- `src/lib/__tests__/saved-card-claim-marker-census.test.ts`
- `src/lib/__tests__/saved-card-claim-recovery-realdb-wiring.test.ts`
- `src/lib/__tests__/saved-card-claim-recovery.realdb.test.ts`
- `src/lib/__tests__/school-member-classification-contract.test.ts`
- `src/lib/__tests__/school-organisation-backfill-fail-closed.realdb.test.ts`
- `src/lib/__tests__/school-pending-adult-resolution.realdb.test.ts`
- `src/lib/__tests__/season-label-adoption-contract.test.ts`
- `src/lib/__tests__/section-edit-focus-return-census.test.ts`
- `src/lib/__tests__/section-edit-refusal-census.test.ts`
- `src/lib/__tests__/seeded-website-nav.test.ts`
- `src/lib/__tests__/semgrep-policy-single-source.test.ts`
- `src/lib/__tests__/semgrep-rule-fixtures.test.ts`
- `src/lib/__tests__/semgrep-suppression-census.test.ts`
- `src/lib/__tests__/sentry-browser-session-canary.test.ts`
- `src/lib/__tests__/sentry-privacy-options.test.ts`
- `src/lib/__tests__/sentry-release.test.ts`
- `src/lib/__tests__/sentry-server-session-canary.test.ts`
- `src/lib/__tests__/servernz-api-version.test.ts`
- `src/lib/__tests__/servernz-cursor-overlap.test.ts`
- `src/lib/__tests__/servernz-settings.test.ts`
- `src/lib/__tests__/servernz-upload-after-save.test.ts`
- `src/lib/__tests__/servernz-version-record-realdb-wiring.test.ts`
- `src/lib/__tests__/servernz-version-record.test.ts`
- `src/lib/__tests__/settled-capture-order-realdb-wiring.test.ts`
- `src/lib/__tests__/setup-docs-db-first-census.test.ts`
- `src/lib/__tests__/setup-gate.test.ts`
- `src/lib/__tests__/setup-readiness-data-keys.test.ts`
- `src/lib/__tests__/shared-form-schema-census.test.ts`
- `src/lib/__tests__/site-content-affiliations-cleanup.test.ts`
- `src/lib/__tests__/site-content-starter-backfill.test.ts`
- `src/lib/__tests__/ssot-authority-default-guard.test.ts`
- `src/lib/__tests__/ssot-comment-stripper-guard.test.ts`
- `src/lib/__tests__/static-import-graph.test.ts`

</details>

<details><summary>Batch 14: 50 files</summary>

- `src/lib/__tests__/stay-date-format-census.test.ts`
- `src/lib/__tests__/stay-envelope-derivation-census.test.ts`
- `src/lib/__tests__/step-up-route-census.test.ts`
- `src/lib/__tests__/stored-night-price-repair-census.test.ts`
- `src/lib/__tests__/stored-short-booking-id-census.test.ts`
- `src/lib/__tests__/stripe-app-intent-metadata.test.ts`
- `src/lib/__tests__/stripe-clearing-report.realdb.test.ts`
- `src/lib/__tests__/stripe-dispute-edit.realdb.test.ts`
- `src/lib/__tests__/stripe-dispute-late-win.realdb.test.ts`
- `src/lib/__tests__/stripe-provider-postings.realdb.test.ts`
- `src/lib/__tests__/stripe-refund-metadata-reason-census.test.ts`
- `src/lib/__tests__/stripe-webhook-events.test.ts`
- `src/lib/__tests__/subject-access-export-census.test.ts`
- `src/lib/__tests__/subscription-age-up-realdb-wiring.test.ts`
- `src/lib/__tests__/subscription-age-up-sync.test.ts`
- `src/lib/__tests__/subscription-liability-opt-in-realdb-wiring.test.ts`
- `src/lib/__tests__/subscription-lockout-age-up.test.ts`
- `src/lib/__tests__/subscription-lockout-call-sites.test.ts`
- `src/lib/__tests__/subscription-lockout-mode-settings.test.ts`
- `src/lib/__tests__/superseded-ask-invoice-carry-realdb-wiring.test.ts`
- `src/lib/__tests__/superseded-capture-planner-census.test.ts`
- `src/lib/__tests__/superseded-intent-card-doors-realdb-wiring.test.ts`
- `src/lib/__tests__/superseded-refund-another-door-hold-realdb-wiring.test.ts`
- `src/lib/__tests__/superseded-refund-notice-realdb-wiring.test.ts`
- `src/lib/__tests__/support/single-file-program.test.ts`
- `src/lib/__tests__/third-duplicate-capture-realdb-wiring.test.ts`
- `src/lib/__tests__/third-duplicate-capture.realdb.test.ts`
- `src/lib/__tests__/token-email-sender-census.test.ts`
- `src/lib/__tests__/typecheck-project-coverage.test.ts`
- `src/lib/__tests__/uncollected-edit-review-share-expand.test.ts`
- `src/lib/__tests__/unpaid-edit-change-fee-owed-realdb-wiring.test.ts`
- `src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts`
- `src/lib/__tests__/unverified-write-copy-contract.test.ts`
- `src/lib/__tests__/upgrade-docs-scope.test.ts`
- `src/lib/__tests__/uploaded-image-route.test.ts`
- `src/lib/__tests__/validation-details-reader-census.test.ts`
- `src/lib/__tests__/waitlist-position-census.test.ts`
- `src/lib/__tests__/website-metadata-setup-gate.test.ts`
- `src/lib/__tests__/whole-club-billing-preview-scope-census.test.ts`
- `src/lib/__tests__/whole-lodge-payment-review-realdb-wiring.test.ts`
- `src/lib/__tests__/whole-lodge-payment-review.realdb.test.ts`
- `src/lib/__tests__/wiki-sync-transform.test.ts`
- `src/lib/__tests__/work-party-booking-correction.realdb.test.ts`
- `src/lib/__tests__/work-party-booking-correction.test.ts`
- `src/lib/__tests__/work-party-correction-call-sites.test.ts`
- `src/lib/__tests__/xero-account-credit-note-stale-live-status-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-account-credit-note-stamp-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-account-mapping-registry.test.ts`
- `src/lib/__tests__/xero-active-operation-statuses-census.test.ts`
- `src/lib/__tests__/xero-base-currency-server.test.ts`

</details>

<details><summary>Batch 15: 50 files</summary>

- `src/lib/__tests__/xero-booking-edit-settlement.test.ts`
- `src/lib/__tests__/xero-booking-invoice-outcome-contract.test.ts`
- `src/lib/__tests__/xero-bt-card-refund-notes.realdb.test.ts`
- `src/lib/__tests__/xero-bt-card-refund-window-query.test.ts`
- `src/lib/__tests__/xero-bt-per-refund-notes.realdb.test.ts`
- `src/lib/__tests__/xero-bt-recount-handbacks-deploy-note.test.ts`
- `src/lib/__tests__/xero-bt-recount-handbacks-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-bt-recount-handbacks.realdb.test.ts`
- `src/lib/__tests__/xero-bt-repair-amount-mismatch-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-bt-repair-request-cash-deploy-note.test.ts`
- `src/lib/__tests__/xero-bt-repair-request-cash-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-canonical-refund-note-void-race-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-connection.test.ts`
- `src/lib/__tests__/xero-contact-containment-census.test.ts`
- `src/lib/__tests__/xero-contact-linker-census.test.ts`
- `src/lib/__tests__/xero-cooldown-giveback-queued-request.realdb.test.ts`
- `src/lib/__tests__/xero-default-hut-fee-account-census.test.ts`
- `src/lib/__tests__/xero-deleted-payment-links-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-deletion-contact-fence-contract.test.ts`
- `src/lib/__tests__/xero-environment-write-gate.test.ts`
- `src/lib/__tests__/xero-inbound-abandoned-operation-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-inbound-cycle-caller-census.test.ts`
- `src/lib/__tests__/xero-inbound-stale-event-takeover-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-late-failure-after-retry-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-late-refund-note-after-resolve-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-links-guard.test.ts`
- `src/lib/__tests__/xero-member-grouping-migration.test.ts`
- `src/lib/__tests__/xero-member-grouping-multiselect-migration.test.ts`
- `src/lib/__tests__/xero-modification-note-repair-claim-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-object-url-write-guard.test.ts`
- `src/lib/__tests__/xero-partial-repair-claim-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-payment-link-metadata-census.test.ts`
- `src/lib/__tests__/xero-payment-status.test.ts`
- `src/lib/__tests__/xero-pending-writer-census.test.ts`
- `src/lib/__tests__/xero-provider-date-boundary-census.test.ts`
- `src/lib/__tests__/xero-refund-method.test.ts`
- `src/lib/__tests__/xero-refund-note-link-repair-void-race-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-refund-note-record-gaps-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-refund-note-stale-live-status-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-refund-note-void-lock-order-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-refund-repair-lost-claim-void-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-refund-request-note-void-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-released-refund-current-cap.realdb.test.ts`
- `src/lib/__tests__/xero-revived-refund-note-report.test.ts`
- `src/lib/__tests__/xero-shared-operation-outcome-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-stale-request-recovery.realdb.test.ts`
- `src/lib/__tests__/xero-stored-completion-key-census.test.ts`
- `src/lib/__tests__/xero-stuck-queued-request.realdb.test.ts`
- `src/lib/__tests__/xero-subscription-category-group-migration.test.ts`
- `src/lib/__tests__/xero-subscription-invoice-retry-realdb-wiring.test.ts`

</details>

<details><summary>Batch 16: 32 files</summary>

- `src/lib/__tests__/xero-success-after-resolution-alert.test.ts`
- `src/lib/__tests__/xero-tax-baseline-byte-identity.test.ts`
- `src/lib/__tests__/xero-tax-category-one-writer-census.test.ts`
- `src/lib/__tests__/xero-tax-rendering-census.test.ts`
- `src/lib/__tests__/xero-token-ciphertext-retirement.test.ts`
- `src/lib/__tests__/xero-unrecorded-refund-note-fence-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-voided-note-recount-realdb-wiring.test.ts`
- `src/lib/__tests__/xero-where-census.test.ts`
- `src/lib/__tests__/xero-wrapper-audit.test.ts`
- `src/lib/__tests__/zero-price-confirmation.realdb.test.ts`
- `src/lib/__tests__/zero-price-payment-call-sites.test.ts`
- `src/lib/club-time/__tests__/club-time-kernel-census.test.ts`
- `src/lib/deploy/__tests__/warmup-host-header-contract.test.ts`
- `src/lib/diagnostics/page-context/__tests__/registry.test.ts`
- `src/lib/diagnostics/tools/__tests__/pool-acquisition-ladder.test.ts`
- `src/lib/diagnostics/tools/__tests__/provision-role.test.ts`
- `src/lib/diagnostics/tools/__tests__/read-only-transaction.test.ts`
- `src/lib/diagnostics/tools/__tests__/registry.test.ts`
- `src/lib/diagnostics/tools/packs/__tests__/booking-membership-pack.test.ts`
- `src/lib/diagnostics/tools/packs/__tests__/finance-pack.test.ts`
- `src/lib/diagnostics/tools/packs/__tests__/support-correlation.test.ts`
- `src/lib/diagnostics/tools/packs/__tests__/untrusted-text-projection-census.test.ts`
- `src/lib/email/__tests__/account-email-booking-context.test.ts`
- `src/lib/email/__tests__/admin-payment-failure-alert-unresolved-booking.test.ts`
- `src/lib/email/__tests__/bounce-mailbox.realdb.test.ts`
- `src/lib/email/__tests__/delivery-status-notification.test.ts`
- `src/lib/email/__tests__/mailbox-bounce-feedback.test.ts`
- `src/lib/help/__tests__/help-corpus.test.ts`
- `src/test/providers/production-import-census.test.ts`
- `src/test/providers/provider-contracts.test.ts`
- `src/test/providers/xero-booking-invoice-manifest-round-trip.realdb.test.ts`
- `src/test/providers/xero-slice-document-journal-tax.realdb.test.ts`

</details>

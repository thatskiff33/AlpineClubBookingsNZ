<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-934`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; a read-only layout render (`src/app/(public)/layout.tsx`) chooses which header to draw from a value it already reads, plus tests and docs.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5848 (ALP-931, merged; added the pre-setup probes this spec reuses). #5850 (ALP-933, merged) stopped the theme cache storing a failed read; this layout reads through that same cache and is merged with it. #5853 (ALP-937, merged) made the shared website chrome omit the club menu, banners and footer on a failed read unless the request is a GET or HEAD; it does not touch this layout, which draws the reduced header on any method, and its text in the `src/proxy.ts` row of `docs/SECURITY-ATTACK-SURFACE.md` is kept beside this branch's sentence. The E2E case writes the `/about` row's menu title directly in the pre-setup project, which runs last with one worker, and restores it in `afterAll`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Differences from the plan

- Measured on a disposable local Postgres with the demo seed and `next dev`, not `pnpm run test:e2e:prepare`: the sandbox has no Docker. Before the fix, the menu-title and banner markers were in the HTML of `/login`, `/forgot-password`, `/reset-password`, `/verify-email`, `/change-password`, `/confirm-email-change`, `/pay/x`, `/chores/x` and `/family-invite/x`, and in the `/login` page data (RSC). `/register` and `/membership-cancellation/x` redirect (307); `/lodge-maintenance` carried neither. After the fix none carries them.
- The E2E probe uses `/login` (HTML and page data) and `/forgot-password`, not `/register`: `/register` only redirects to `/join/apply`, which the gate answers with its 503.
- The probe uses its own `SIGN_IN_CHROME_PROBES` list of the `SingleProbe` type #5848 added, with its own poll, because `preSetupBody` waits for the holding screen, which a sign-in page never shows. The page-text writer #5848 added is generalised to `replacePageText` and shared by both probes.
- The shared header bar is its own file (`src/components/website-header-bar.tsx`), so the pre-setup header never imports the module that lists menu pages. The set-up render's HTML was compared with main's and is byte-identical.
- `docs/E2E_PLAYWRIGHT.md` lists no pre-setup probes, so it is unchanged.

## Owner decision

DECIDED, 18 Dec 2026 (owner, decision pop-up in the Sekreton lane session): logo and name only, as built.

## Review

One independent security lens (Opus, high effort, with `INV-SSOT` in its brief), chosen because this closes an information disclosure on the pages the setup gate leaves open. It read `e82ced2dc8` (the same tree as the docs commit) and found no blockers; six Low findings:

- Fixed: the wording on a failed read (layout comment, attack-surface doc, changelog). Since #5850 (Sekreton ALP-933) the theme cache never stores a failed read, so on a set-up club a blip keeps the full chrome while a good answer is cached; only a response with no good answer cached draws the reduced header.
- Fixed: the layout skips the banner query until the site is open and passes the club name it already has to the header.
- Fixed: the E2E path check now matches the page data's JSON form as well as HTML, and the set-up control requires the path too.
- Fixed: the unit test now also checks the props sent to the provider stack (they reach the browser as page data). Mutation-checked: passing the banners into those props fails the three pre-setup cases.
- Fixed: the seed citation in the spec.
- Not changed, with reasons: the layout's open check is written as `isComplete && !readFailed`, while `src/app/not-found.tsx` and `setupInProgressMetadata()` test `isComplete` alone. They agree today because a failed read reports not complete. One shared check across all three would change ALP-931's files and the metadata guard, which is outside this task; the layout's extra half is defence in depth and is unit-tested.
- Not changed, outside this task: before setup, the club identity record (lodge name, contact addresses, social links) still reaches the page data through the provider stack, as it does on main. It is not the page inventory #2420 F1 protects, and the sign-in pages read it.

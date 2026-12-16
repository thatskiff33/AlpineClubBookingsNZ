<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-931`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None - no material deviation as docs/agents/ISSUE_WORKFLOW.md "Plan deviation" defines it; the smaller differences from the approved plan are listed under "Differences from the plan" below.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; a read-only render (`src/app/not-found.tsx`) gains one cached read, plus tests and docs.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5839 (ALP-915, recorded the exposure this fixes); #5847 (ALP-929, open, edits the `NotFound` docblock in the same file; this change touches only `loadNotFoundContent()` and its docblock). The E2E case writes the `/404` row directly in the pre-setup project, which runs last with one worker, and restores it in `afterAll`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Differences from the plan

Built to the lane-approved plan for Sekreton ALP-931 (no GitHub issue, under the owner's 6 Dec 2026 rule), rebuilt from scratch on `a5efd72880` after the first build's commits were lost before publishing. Test-only commit first, then the fix. None of these is material (no table, money path, provider call, invariant or scope change):

- E2E probe addresses are unique per poll attempt (`/API/alp931-probe-<run>-<n>.png`, `/API/missing-page-<n>.png`, an RSC variant, `/definitely-missing-<n>`, `/_not-found?attempt=<n>`), because the `[...slug]` catch-all stores its 404 responses and the spec's direct database writes clear nothing. `/_not-found` was added. The set-up control also uses a fresh address each attempt. No address contains the marker.
- A probe counts as pre-setup when it shows the holding screen or the built-in not-found text, because a production `/_not-found` draws no site layout and so never shows the holding screen.
- The guard is `if (!setup.isComplete) return null;`: a failed setup read already reports not complete.
- The new docblock paragraph sits on `loadNotFoundContent()`, not on the `NotFound` docblock that ALP-929 edits.
- The "Static-Asset URLs" stated-limit paragraph in `docs/SECURITY-ATTACK-SURFACE.md` repeated the claim and was rewritten too.

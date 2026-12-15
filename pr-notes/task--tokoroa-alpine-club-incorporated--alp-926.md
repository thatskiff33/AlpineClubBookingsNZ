<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-926`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None - no material deviation as docs/agents/ISSUE_WORKFLOW.md "Plan deviation" defines it; the smaller differences from the approved plan are listed under "Differences from the plan" below.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only the Setup page's client-side focus handling, its unit test and docs change.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No server writer is edited.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Differences from the plan

None of these is material (no table, money path, provider call, invariant or scope change):

- Added `size-allowances.d/alp-926-setup-refresh-focus.md`: `SetupPageClient`
  was already 454 lines, over the 300-line function ratchet, and grows by three
  lines (the hook, `capture()`, and the release inside `loadSetup`'s `finally`),
  declared at 457. Splitting the component is out of scope.
- Added this notes file, and named the changelog fragment
  `changelog.d/alp-926-setup-refresh-focus.md` as other Sekreton fragments are.
- After review, the focus release moved from `.finally()` on the refresh's
  promise into `loadSetup`'s own `finally` (a new optional `onSettled`
  argument), so it lands in the same update that re-enables Refresh and does
  not rely on React batching two updates.
- After review, `docs/TESTING.md` names `setup-page-attention.test.tsx` as the
  admin Setup coverage for the disabled-control focus rule.
- The brief asked for a Playwright check on the Setup page itself. The check
  run was a one-off on a minimal page with a button disabled by its own click
  handler (the page needs a running app and database), output in the PR body.
- The two companion suites the review named are in `src/components/__tests__/`,
  not `src/lib/__tests__/`; `test:named` ran them at their real paths.
- Only Refresh is fixed. Mark Setup Complete, the provider Test email,
  Acknowledge, Skip and Reopen still drop focus the same way; they are out of
  scope and queued as Sekreton ALP-927.

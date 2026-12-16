<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-930`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the lane-approved plan for Sekreton ALP-930 (no GitHub issue, under the owner's 6 Dec 2026 rule): test-only. The #4259 MUTATION test waits for the first run's Xero client call instead of the row reading RUNNING, ends the hung first run inside the test, and the 20 ms real-time poller moves verbatim to `helpers/clock.ts` as `waitUntilReal`.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; test files and this notes file only.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed. The test now also ends the dead first run in a finally block and checks that, once the retry has closed the row (no longer RUNNING), its late give-back matches nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5837 (ALP-923, the PR whose CI showed the failure; its code is not reached by this test); #5215 (the same wait fixed in the #4256 sibling test).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

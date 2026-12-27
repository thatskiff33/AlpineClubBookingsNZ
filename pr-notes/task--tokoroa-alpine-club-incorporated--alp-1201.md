<!-- ALP-1201: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1201`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what the booking page draws changes: two display components and the wording in `refund-request-card-refund-copy.ts`. The appeal list is also read again, from the same route, when the page refreshes. No query, route or writer changes, and no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. The page's maximum stays advice; the appeal route and the approval still check it themselves.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on these files and the appeal reading are #6130, #6114, #6123, #6109, #6049, #6056, #5887, #5754, #5102 and #5169. #6114 (ALP-1192) and #6130 (ALP-1200) own the figures the list shows; this change reads them as they are and adds no sum. Their suites stay green. Of the unmerged branches on `origin` on 28 December 2026, only `alp-1205` touches these files, and only `docs/guides/refund-requests.md`. No counterpart writer changes
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

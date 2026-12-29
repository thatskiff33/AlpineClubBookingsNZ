<!-- ALP-1275: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1275`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer class (`INV-LOCK-001`), no lock key and no acquisition order (`INV-LOCK-002`): the change only shapes what a reader of the booking page is shown. The two changed or new `src/lib` files are synchronous helpers for wording that write nothing. No site is added to the lock register (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken, so there is no key source and nothing is re-read under one. The page's reads are unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition, claim or side effect is made.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on these files are #6155, #6159, #6157, #6142, #6128, #6130, #6114, #6109, #6093 and #6049. #6157 (ALP-1239) set the pattern followed here: the viewer rule applied where the data is built. The writers of a request's summary still call `buildChangeRequestSummary`, whose output is unchanged (its existing tests pass), so no counterpart writer changes. Open PRs were not listed from this sandbox.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

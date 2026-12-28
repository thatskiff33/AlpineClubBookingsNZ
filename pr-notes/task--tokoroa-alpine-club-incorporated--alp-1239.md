<!-- ALP-1239: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1239`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer class (`INV-LOCK-001`), no lock key and no acquisition order (`INV-LOCK-002`): the change only shapes what a reader of the booking page is shown. `src/lib/booking-history.ts` is a synchronous builder that writes nothing; it now also imports the pure `refund-appeal-summary.ts`. No site is added to the lock register (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken, so there is no key source and nothing is re-read under one. The page's reads and its one read-only snapshot are unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition, claim or side effect is made; the builder returns display rows only.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on these files are #6136, #6142, #6128, #6139, #6130, #6116, #6114, #6109, #6093 and #6056. #6114 (ALP-1192) and #6142 (ALP-1201) own the figures the card and the appeal list show; this change reads the same rows and adds no sum. No unmerged branch on `origin` on 28 December 2026 touches these files. No counterpart writer changes
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

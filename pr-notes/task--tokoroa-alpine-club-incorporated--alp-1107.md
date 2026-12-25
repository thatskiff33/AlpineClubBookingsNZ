<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1107`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None, and no lock key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`: no tier, order or registered site changes). Only browser components change. They send the same requests as before to the change request and price estimate routes, and word the replies differently.
- Immutable pre-lock key source and mutable under-lock re-read: None. Nothing here locks or reads the database.
- Status-guarded claim and proof that a lost claim runs no side effect: None. No claim is added or changed, and no request is retried by itself: a lost reply tells the officer where to look first.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6056 and #6041 added the wording this extends. What a lost reply may already have saved was read from the current change request route and its promo submit code, last changed by #5794, #5453, #5449 and #4634; the merge list was checked, not each pull request's diff. This change touches no writer. The other open pull requests on 25 Dec 2026 (#6067, #6065, #6061 and #6049) change none of these component, wording or change request files.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

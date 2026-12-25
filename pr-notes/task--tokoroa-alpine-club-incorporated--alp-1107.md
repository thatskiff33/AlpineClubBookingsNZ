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
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6056 and #6041 (the wording this extends). For what the change request route may already have saved when a reply is lost, the last merges to it were read: #4634 (the promo correction request), #5794, #5453 and #4350 (the estimate). None shares a writer with this change. Open pull requests were not read, because this workspace has no access to them.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

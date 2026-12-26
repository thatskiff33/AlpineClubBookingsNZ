<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1118`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None, and no lock key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`: no tier, order or registered site changes). Only browser code changes. It sends the same bodies as before to the same two exception request routes, and words the replies differently.
- Immutable pre-lock key source and mutable under-lock re-read: None. Nothing here locks or reads the database.
- Status-guarded claim and proof that a lost claim runs no side effect: None. No claim is added or changed, and no request is retried by itself. A lost claim to replace a request still answers 409, and the card still says nothing new was sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6056 and #6041 added the shared wording this extends. What a lost reply may already have saved was read from the two current exception request routes. The merges on `main` up to #6091 were checked by title, not by reading each diff. Open pull requests were not checked, because GitHub cannot be reached from this sandbox. This change touches no writer.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

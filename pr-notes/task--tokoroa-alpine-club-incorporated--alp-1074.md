<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1074`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, transaction, lock or key changes. This corrects tests, one source comment and the docs. They claimed which waiter runs first after a kept bank-transfer settle commits. `INV-LOCK-001` (tier) and `INV-LOCK-002` (order) are unchanged: the settle takes `lock(1)` then the `Payment` row, and the note's status write, allocation write, removal and outbound completion take the `Payment` row, then the link rows. No participant is added or removed for `INV-LOCK-003`'s registry.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The test's reader takes `lock(1)` and then the `Payment` row, as a cancel does, and reads the total and the correction's links while holding both.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is touched.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open on 25 Dec 2026: #6045 and #6047. Neither touches the files changed here except the shared locking guide and payment invariants (other paragraphs). Both add their own import to `concurrency-lock-races.realdb.test.ts`, which this branch leaves alone. Only five merged pull requests have touched the race test, its wiring test or the status write: #6031 (the uncapped-price cancel after a void; its case now shares the parking helper), #5926 (ID sort order), #5765 (capture proof for a bank transfer), #5532 (#5251 and #5289: the status write, link-only payments and the outbound completion, which these cases guard) and #5231 (#4449: the allocation write and removal, which they also guard). The last ten to touch the locking guide or the payment invariants: #6031, #6042, #6039, #6033, #6027, #6025, #6026, #6024, #6008, #6004. None changes the order of the settle and a modification note's writers.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

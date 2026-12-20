<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1020`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Test files only; no production code, lock, advisory key, transaction or write (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: None: no production code changes.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect changes.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5910 (ALP-1015) rewrote `INV-ADDPAY-036`; this PR only adds tests for the behaviour it states. Existing deleted-booking tests pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- ALP-1227: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1227`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only a rule for future migration files, the test that checks it and documents change. No migration, lock or timeout value changes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. The recovery this rule relies on was documented by #6133, and the lock timeout came from #3377; both keep their wiring and values.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

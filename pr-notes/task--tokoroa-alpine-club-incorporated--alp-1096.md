<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1096`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Only test files and docs change: the race suites' own Prisma clients are wrapped where they are built, so a finished suite lets them go. No test body, lock, key, order or assertion moves (`INV-LOCK-001` to `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Not applicable, no writer changes. `main` is merged in as of #6056, including the suites #6045 and #6047 added to the harness. The full harness passes on PostgreSQL 17 (2,385 passed, 3 skipped).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

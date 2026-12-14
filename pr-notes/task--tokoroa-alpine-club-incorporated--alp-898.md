<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-898`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The change is one browser test's wait, a helper comment, a testing doc and the sandbox setup command; nothing under `src/` or `prisma/` changes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A
- Status-guarded claim and proof that a lost claim runs no side effect: N/A
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

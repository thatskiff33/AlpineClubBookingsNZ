<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-949`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The change is a read-only CI gate script, its test, one flag on the workflow step that runs it (`--main-push`, on a push to `main` only) and docs; it adds no writer, transaction or lock.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable; nothing is locked or written.
- Status-guarded claim and proof that a lost claim runs no side effect: Not applicable; there is no claim and no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Not applicable; no writer changed. The gate script's other callers (`scripts/__tests__/same-release-expand-contract.test.ts`, `src/lib/__tests__/review-findings-contracts.test.ts` and the two migration contract tests that run it over fixture trees) pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

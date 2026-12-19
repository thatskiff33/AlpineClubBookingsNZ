<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1000`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The change is a read-only CI gate script, a shell library it sources, the epic deploy rehearsal's git listing and their tests; it adds no writer, transaction or lock.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable; nothing is locked or written.
- Status-guarded claim and proof that a lost claim runs no side effect: Not applicable; there is no claim and no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Not applicable; no writer changed. PR #5862 (the stamp-order check this follows) is merged; the gate's callers (`scripts/__tests__/same-release-expand-contract.test.ts`, `src/lib/__tests__/review-findings-contracts.test.ts`, `src/lib/__tests__/adult-member-hosting-coverage-migration.test.ts`) pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

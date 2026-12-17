<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-919`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only a CI workflow step, its pinning test, docs and a changelog fragment change; no app code.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. #5832 (merged) touches the same contract suite; this PR merges main after it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

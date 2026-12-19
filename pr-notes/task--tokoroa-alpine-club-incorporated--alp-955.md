## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The change is a test, its scanner, and a comment on `noCrlf` in `src/lib/zod-helpers.ts`.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock is taken by the changed code.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None apply. No writer, transaction or lock is touched; #5492 added `noCrlf` and this adds only the census that guards it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

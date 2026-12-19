## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The change is test code only: three census tests and a new test-support helper.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock is taken by the changed code.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None apply. No writer, transaction or lock is touched; #5870 added the third copy of the program builder this consolidates.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A: no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The refusal responses write no data. INV-LOCK-001, INV-LOCK-002 and INV-LOCK-003 are unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: Neither response takes a lock or changes the eligibility read.
- Status-guarded claim and proof that a lost claim runs no side effect: Neither refusal claims a row. Both return HTTP 403 as before.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No overlapping open PR identified. Last ten on these routes: #6082, #5927, #5555, #5453, #5033, #4205, #3921, #3628, #3124, #2740. The admin-on-behalf and rooms lodge-scope tests pin the same sentence. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer or lock changes; only content selection changes.
- Immutable pre-lock key source and mutable under-lock re-read: No lock or state read added.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim changed; the existing per-recipient sender handles claims as before.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No matching open PR found. #5890, #5646, #5546, #5629, #5543, #5496, #5505, #5471, #5382 and #5468 leave delivery to the existing sender. The audience test verifies the same payload and result with either direct input.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

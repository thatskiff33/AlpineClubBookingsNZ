## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Read only. No writer, lock or acquisition order changes under `INV-LOCK-001`, `INV-LOCK-002` or `INV-LOCK-003`.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The member's request ids identify the tasks in one batched read.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect. Dismiss and reopen still own the task state.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6114 replaces the decline-only reader. The export shares the bank and cash part of `readApprovedAppealOutcomes`, which both versions use. Last ten merged across the subject access export and appeal outcome reader: #6109, #6049, #6061, #5887, #5834, #5793, #5787, #5606, #5547, #5514. The subject access PostgreSQL and appeal outcome tests cover the read. No transaction, state transition or outbox changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

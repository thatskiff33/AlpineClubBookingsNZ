## Plan Deviation

- None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Existing-note create and inbound sync take the Payment row alone for pointer adoption; no advisory lock, operation claim or link lock in this transaction (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Local payment ID from the candidate. The shared adoption reads disqualifying refund-note links after taking Payment.
- Status-guarded claim and proof that a lost claim runs no side effect: No operation claim here. A stored void refuses adoption. Both commit orders run on PostgreSQL for both writers.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5302 repair completion, #4884 explicit void, #4193 nightly heal retain their order. Recent subsystem PRs #5769, #5765, #5761, #5734, #5713, #5647, #5648, #5544, #5532, #5153: no change to their sizing, settlement, link writes or recounts. Open #5799 and #5805 do not change this ordering. `advisory-lock-guard.test.ts` pins the two callers.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

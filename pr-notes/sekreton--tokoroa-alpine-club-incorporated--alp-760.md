## Plan Deviation

- None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Existing-note create and inbound sync take the Payment row alone for pointer adoption; no advisory lock, operation claim or link lock in this transaction (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Local payment ID from the candidate. The shared adoption reads disqualifying refund-note links after taking Payment.
- Status-guarded claim and proof that a lost claim runs no side effect: No operation claim here. A stored void refuses adoption. Both commit orders run on PostgreSQL for both writers.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5302 repair completion, #4884 explicit void, #4193 nightly heal retain their order. Recent subsystem PRs #5769, #5765, #5761, #5734, #5713, #5647, #5648, #5544, #5532, #5153: no change to their sizing, settlement, link writes or recounts. Also #5747 (`xero-sync.ts`) and #5650 (`payment-transactions.ts`: holds the Payment row for the edit hand-back close, taken first inside its caller's transaction, so no cycle). #5805 is merged. Open #5799 does not change this ordering; open #5822 touches `bank-refund-void-answer.ts`, which calls `reconcileXeroCreditNote` for lookups only. `advisory-lock-guard.test.ts` pins the two callers.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Review Findings

Payment-and-locks review of PR #5824 at 9e99251cf2 (READY):

- Medium (same check-then-write in `xero-operation-outbox.ts` and `xero-booking-repair-passes.ts`): queued as Sekreton ALP-917, outside #5310's scope.
- F2 (adoption header and SSOT wording overclaimed): FIXED (14a497a18e). The PR description's Single Source Of Truth section is reworded the same way.
- F3 (pointer precondition read before the Payment lock and not re-checked under it; pre-existing window): queued as Sekreton ALP-917.
- F4 (name the regression proofs): FIXED in the PR description (Tests Added Or Updated); no commit.
- F5 (Linked Issue and Concurrency And Lock Impact citations): FIXED (commit "Record the review round and cite the current lock PRs in pr-notes") here and in the PR description.
- F6 (#5310 docs paragraph placement): FIXED (461e3ebe07).
- Census idea (pin every pointer writer, not only `adoptExistingRefundNote` callers): queued as Sekreton ALP-917.

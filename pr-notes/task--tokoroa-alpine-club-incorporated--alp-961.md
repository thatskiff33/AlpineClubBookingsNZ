## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: the paid cancel's claim (booking lifecycle and settlement money) already holds global `lock(1)`, lodge, member credit, then the `Payment` row (`INV-LOCK-001`, `INV-LOCK-002`). The captured-row write and its journal receipt now run inside that claim, re-taking only the `Payment` row it holds. No new key, order, participant or acquisition site (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the payment id comes from the booking re-read under the claim's locks. `seedUnevidencedCardCapture` re-reads the payment and its rows under the `Payment` row lock before it decides to write.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. A repeat cancel is refused before any credit, row or receipt: 409 when it meets the first one under `lock(1)`, 400 when it comes later. All of them commit or roll back with the claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: merged into this branch since it was built, and read beside it: #6280 (ALP-1442) changes `booking-cancel.ts` elsewhere (the clean-up after a cancel commits, and the cancel of a payment never captured), not the credit branch; #6283, #6279, #6282 and #6285 overlap only in shared docs, and none changes when the missing card row is written. Recent merges on `booking-cancel.ts`, `group-cancel.ts` and `payment-transactions.ts`: #6273, #6238, #6246, #6208, #6209, #6193, #6198, #6173, #6152 and #6112. Counterpart writers: an edit hand-back's raise, the hand-back closes and the other account credits use the same one writer. A card capture waits on the `Payment` row, then counts beside the row. A capture that lands first is #5665. Tests: `modification-refund-prepersist.realdb.test.ts` and `booking-cancel.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

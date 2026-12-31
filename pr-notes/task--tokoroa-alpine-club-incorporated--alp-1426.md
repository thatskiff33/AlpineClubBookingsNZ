## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: none changed. `legacySeedCents` is a pure figure over rows already read. The back-post that reads it keeps its order: global `lock(1)`, the lodge key, the sorted member credit keys, the Payment row, the Booking row (`INV-LOCK-001`, `INV-LOCK-002`). No lock site or key is added (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The back-post judges the figure on rows it reads after its locks are held.
- Status-guarded claim and proof that a lost claim runs no side effect: none added or changed. The back-post now records no card refund for a late payment handed back by bank, where it used to refuse the booking.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on `booking-ledger-projection-census-classes.ts` are #6246, #6130, #6112, #5988, #5820, #5738, #5609, #4890, #4791 and #4247. #6246 made the back-post read this figure; nothing else reads it but the census. The hand-back's writer (`resolveManualRefundTask`) is unchanged, and the new `booking-ledger-back-post.realdb.test.ts` case runs it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

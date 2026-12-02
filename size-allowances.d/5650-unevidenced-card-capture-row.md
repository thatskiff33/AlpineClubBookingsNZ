# File-size allowances for #5290 (edit hand-back on a card payment Stripe has no record of)

The refund allocator needs one row to place a hand-back on when a succeeded
card payment has no intent and no ledger rows. The pure rule that builds that
row sits beside `legacyBackfillRows`, the other row this module derives from
the payment alone, and uses this module's `applyRefundStatus` and its loaded
payment type; the allocator writes it under the Payment lock it already holds.
A separate module would have to import both back from here, a cycle.

file: src/lib/payment-transactions.ts
lines: 1966
reason: the pure `unevidencedCardCaptureRow` beside `legacyBackfillRows`, and `seedUnevidencedCardCapture`, the one writer of that row and its receipt under the Payment lock, which the hand-back raises and `applyLocalRefundAllocation` call, and the allocator's `preferNonCardCharges`, which places a bank hand-back on non-card rows first (#5290, PR #5650 review). It recounts with this module's `reconcilePaymentAggregatesUnderLock`, so a separate module would import it back from here.

The edit account-credit writer passes the edit's journal on to the allocator,
so a credit on such a payment can hold the intentless row and post its
receipt (#5290 review). The parameter belongs on the writer it feeds.

file: src/lib/member-credit.ts
lines: 1227
reason: the optional `journal` parameter on `createBookingModificationCredit` and its import, passed to `applyLocalRefundAllocation` (#5290).


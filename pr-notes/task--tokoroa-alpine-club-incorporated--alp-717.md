<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-717`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

A note that names a bank hand-back, a paid-another-way close or a refund request is left out of the payment-wide cover. Those notes answer bank cash, so they must not hide a card refund that still has none of its own, or shrink the amount the treasurer is asked to raise. An untagged note still counts: that is the old fold, and the finding stays check-only when those notes already cover the counted card refunds. The recorded row names the invoice (`creditsInvoiceId`). The documented command passes `--booking`, because `--apply` also runs the other safe actions on that booking and sends queued Xero work.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Global `pg_advisory_xact_lock(1)`, then the Payment row (`lockPaymentForRefundedTotal`), then the refund-note link (`writeHandMadeRefundNoteLink`). No new advisory key (`INV-LOCK-001`). Order is lock(1) then the Payment row (`INV-LOCK-002`). One new site, `recordHistoricalCardRefundNote#1` (`INV-LOCK-003`), beside `claimResolveRecordingRefundNote#1`.
- Immutable pre-lock key source and mutable under-lock re-read: The action key is a digest of the booking, payment, refund, invoice and the amount the dry run asked to record. Inside the lock the gap is read again. A key that no longer matches, or a gap that has closed, writes nothing.
- Status-guarded claim and proof that a lost claim runs no side effect: There is no status claim on an existing row. The write is a new succeeded refund-note row plus the link. A note already recorded, a note larger than the gap, or this payment's own retired link throws `ManualBookingPaymentError` and the transaction rolls back, so nothing is written. A second run of the same key finds the gap closed and writes nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #4421 (`claimResolveRecordingRefundNote#1`, the same lock order and the same link writer), #4162 (`recordHandMadeRefundNoteLink` inside `resolveManualRefundTask#1`), #4312 and `INV-ADDPAY-047` (a card refund's own note, which a historical refund still does not get automatically), #4493 (credit-release refund notes from the cutover onward), #5233 (a retired note is refused), #5760 (current main). No schema change. The Xero check runs before the transaction and the re-read after it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

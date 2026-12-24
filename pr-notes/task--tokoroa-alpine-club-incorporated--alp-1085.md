<!-- #5535: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1085`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Card refund cash and dead card refund settlements (`INV-LOCK-001`, `INV-PAY-147`, `INV-PAY-149`). No advisory key is added and no order changes (`INV-LOCK-002`). (1) The resend preflight's slice mark now runs in one short transaction of its own under the Payment row (`lockPaymentForRefundedTotal`, the wait budget the other holders of that row use), then the recovery row by its guarded update: the order the failed-later writer already uses. (2) "Nothing left owed" writes the mark in the claim it already made under `lock(1)`, the row re-read and the Payment row (`lockDeadCardRefundRow#1`). The guide's dead-row, slice-evidence and plan-writer sections and that site's inventory entry are updated (`INV-LOCK-003`); no site is added.
- Immutable pre-lock key source and mutable under-lock re-read: No advisory key in the preflight, so no key source; the Payment row is named by the recovery row's own `paymentId`. After taking it the preflight reads the payment's recorded refunds and every card refund row. A refund the ledger has since recorded as failed is neither marked nor counted. The close reads its payment under the same row, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: The preflight's mark is the existing `updateMany` compare-and-set on the stored plan as read, `PROCESSING` and the runner's `processingStartedAt`; a lost one throws, the transaction rolls back and no slice is sent. A hold throws after the commit and before any send. The close's claim is unchanged but for the mark it also writes; a lost one is the 409 it was.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the preflight, the recovery runner, the failed-later writer and the dashboard answer: #6027, #5981, #5949, #5939, #5918, #5906, #5887, #5799, #5793, #5627. Counterparts reconciled: the runner's claim, the failed-later writer (`keepFailedLaterCardRefundOwed`), the dashboard answer and its Undo, the sender's reservation (`reserveCardRefundSlice`), "Nothing left owed" (`closeCardRefundNothingLeftOwed`), "Paid another way" and the developer repair (`repairDeadCardRefund`). Forced on real PostgreSQL in `card-refund-earlier-key.realdb.test.ts`: the close against the mark in both orders, two rows of one debt, and a refund failing between the ledger write and the mark. No stored value changes shape: `madeRefundId` is what the deployed code already writes and reads. During a blue/green switch the old colour can still send a debt under its new key without looking for the earlier refund, and can close a row without the mark, which the new code reads through the attribution instead.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The refunds are the ones the preflight already lists, before the transaction opens.

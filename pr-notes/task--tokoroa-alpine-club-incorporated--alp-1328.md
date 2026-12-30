<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1328`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Writers of the Xero outbox: the card payment's receipt, and its return after a supplementary invoice is sent. Anchor tier only, no `lock(1)` (`INV-LOCK-001`). The return takes every booking change the shortfall's invoice bills, sorted, through `lockSupplementaryInvoiceAnchors`, holding nothing else and taking nothing after them (`INV-LOCK-002`). It is a new holder of an existing key, registered in `docs/CONCURRENCY_AND_LOCKING.md` and `advisory-lock-guard.test.ts` (`INV-LOCK-003`). No new key and no new raw lock site. The receipt's worker may also run the existing superseded-invoice move, holding nothing, under that move's own keys and order.
- Immutable pre-lock key source and mutable under-lock re-read: The return's keys are the ids of the changes that raced the first invoice, read from the figures stored with that invoice's link. Under them it reads the shortfall's operation and link again, and does nothing unless the link is active and no officer answered the operation. The receipt's plan store, under the payment's own change's key as before, now also reads again how much other writers record and how much the shortfall's invoice may take, and decides again if either moved.
- Status-guarded claim and proof that a lost claim runs no side effect: A receipt goes back through `returnOutboxRowToPending`, guarded on FAILED, the refusal, no stored plan and no officer's mark; a lost guard writes nothing. The plan store keeps its guard on the running claim, and nothing is sent without a stored plan. `primary-invoice-edit-race.realdb.test.ts` proves on PostgreSQL 17 both orders of the Retry and the receipt that is still deciding: each payment is recorded once.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged and reconciled: #6207 (ALP-1258, a Retry and its send gate refused beside an officer's mark; the hold here ends on the same reading of marks, `readOfficerMarkedMoney`), #6205 (ALP-1300, a failed payment on a booking's own invoice, not these rows), #6153 (ALP-1257, the return on enqueue and the second look, both reused), #6155, #6149, #6111, #6096, #6077, #6049, #6069, #5760 and #5534. Open pull requests could not be listed from this sandbox (no GitHub access), so the lane checks them before landing. Counterparts checked: supplementary enqueue, Retry claim, late-capture requeue, send gate, officer's mark and resolve, shortfall sweep and task raise, receipt enqueue, planning gate, plan store and second look, superseded-invoice move, a treasurer's keep, the credit-release sweep and booking repair. Old and new code together: the stored plan gains two optional fields the old code ignores; until the old code stops, a payment it handles is recorded as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

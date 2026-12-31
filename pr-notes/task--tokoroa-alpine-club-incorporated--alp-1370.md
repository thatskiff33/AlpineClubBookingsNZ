<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1370`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One writer of the Xero outbox, the card payment's receipt, on its existing keys. Anchor tier only, no `lock(1)` (`INV-LOCK-001`). The planning gate takes the booking's supplementary-invoice key, then, in a separate transaction holding nothing else, the plan store takes the paid change's key (`INV-LOCK-002`). No new key, order, holder or raw lock site, so the inventory in `docs/CONCURRENCY_AND_LOCKING.md` and `advisory-lock-guard.test.ts` gains no row (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The key is the change the captured payment's row or reason names, else the booking. Under it the plan store reads again who records the payment, what other writers count, the ordered invoices, and what the first and shortfall invoices may take. It now checks their legs together against that one share (`legsFitShare`) and decides again if they no longer fit.
- Status-guarded claim and proof that a lost claim runs no side effect: The plan store's `updateMany` is guarded on this run's RUNNING claim and the planning code, unchanged; a lost claim stores nothing and nothing is sent without a stored plan. A stored plan retried beside a paying invoice it did not know of is refused where both would record more than was captured (`rivalOfStoredPlan`). `primary-invoice-edit-race.realdb.test.ts` runs on PostgreSQL 17.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files' behaviour, reconciled: #6213 (ALP-1328, the share rule reused here), #6153 (ALP-1257, the hold for a missing shortfall invoice), #6155, #6077 (a Retry bills the queued amount), #6069 (combined invoices counted in full), #6049, #5760 (the credit-release sweep's share), #5534, #5493 and #5301 (kept captures). Open: #6223 (ALP-1294) sets the first invoice's card figure on cancelled bookings, where this share is 0; its link save takes `lock(1)` then the Payment row, and the receipt takes neither and waits while an invoice create runs. Counterparts checked: supplementary enqueue, Retry claim, send gate, superseded-invoice move, late-capture requeue, officer's mark, shortfall sweep, primary create and link save, credit-release sweep, a treasurer's keep and booking repair. Old and new code together: the stored plan's shape is unchanged, and either release sends a stored plan's legs as they are. An outgoing worker that claims a new receipt before it is planned finishes it as recorded by the change's invoice; the enqueue and the repair report both treat that row as no receipt, and the after-deploy step finds it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

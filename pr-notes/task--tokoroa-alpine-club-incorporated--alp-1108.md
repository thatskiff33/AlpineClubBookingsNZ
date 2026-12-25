<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1108`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Group settlement initiation (settlement money and booking status), Tier 2 `pg_advisory_xact_lock(1)` as before (`INV-LOCK-001`); the child commit then takes each child's lodge key in sorted order through `acquireLodgeCapacityLock` (`INV-LOCK-002`). No lock site, key or order is added or moved, so the site registry is unchanged (`INV-LOCK-003`; `advisory-lock-guard.test.ts` passes untouched). Both transactions keep `LOCK1_HOLDER_TRANSACTION_BUDGET`.
- Immutable pre-lock key source and mutable under-lock re-read: `groupBookingId` is the immutable key. Under `lock(1)`, before any lodge lock, claim or write, both bank-transfer transactions re-read the settlement's `status`, `source`, `amountCents`, `xeroInvoiceId` and `stripePaymentIntentId` (`SETTLEMENT_BINDING_SELECT`) and ask `cardPaymentSettledBeforeInvoice`: a payment applied since the Stripe read ends the request as already settled; a card intent other than the one read refuses it. The child commit now reads that row once at its start instead of once per method; nothing in the transaction writes it.
- Status-guarded claim and proof that a lost claim runs no side effect: An already-settled or refused request claims no bed, writes no settlement, queues no invoice and cancels no intent. Proven on real PostgreSQL in forced lock order by `group-settlement-invoice-binding-races.realdb.test.ts` (the ALP-1108 cases): capture before the claim, between the claim and the invoice, the same with a joiner newly claimed, capture after the invoice, and another tab's intent at either point.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed settlement files: #5855, #5622, #5175, #5140, #5083, #4716, #4708, #4636, #4623, #3955. Counterpart writers, none changed: the card apply (`applyGroupSettlementSucceeded` via `settleConfirmedChildrenAndNotify`, which refuses an intent the settlement has left), the card attach, `markGroupSettlementIntentRefunded` and `markGroupSettlementIntentFailed`, the reaper, the organiser cancel and the invoice create worker. All take `lock(1)` first. The apply, attach and mark writers never lose to a stale write here because each transaction re-reads after locking.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The Stripe read runs before the first transaction and the best-effort cancel after the last commit, both as before.

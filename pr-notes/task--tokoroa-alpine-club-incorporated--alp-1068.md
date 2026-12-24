<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1068`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement-money writers that recount a payment's rows (`reconcilePaymentAggregates`, 17 call sites). `INV-LOCK-001`: no tier changes; each site already holds the `Payment` row, some after `lock(1)`, the lodge key and the member key. `INV-LOCK-002`: order unchanged; the new reads are plain SELECTs after the caller's last lock, with no `FOR UPDATE`, so nothing new waits. `INV-LOCK-003`: no key or lock is added; `advisory-lock-guard.test.ts` lists the new file as a reader of the note allocation links, not a writer.
- Immutable pre-lock key source and mutable under-lock re-read: The recount locks `Payment` by id and reads its rows under that lock, as before. The Xero links, the booking's status and the invoice id are read after it, on the same transaction. Every writer that changes what a correction counts takes the same `Payment` row before it writes, so whichever commits second decides on what the first left.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is added or changed. The recount writes the `Payment` columns it always wrote, and still sends no email and queues nothing: it drops the floor's alert and writes no officer marker, which the note's own sync does.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open on 25 Dec 2026: #6045 (edits `payment-transactions-refunds.test.ts`) and #6047 (edits `bank-refund-void-follow-up.ts` and the capacity-race stand-in); both also add an import to `concurrency-lock-races.realdb.test.ts`, so expect a one-line merge there. Neither changes the recount or the note writers' order. Last ten merged on `payment-transactions.ts`: #6027, #6006, #5986, #5982, #5953, #5650, #5418, #5313, #4998, #5061. On the locking guide: #6050, #6031, #6042, #6039, #6033, #6027, #6025, #6026, #6024, #6004. #6031 added the `INV-PAY-180` alert this relies on, and #6050 corrected what its race tests promise about waiter order; the new race cases promise none either. Counterpart writers: the kept settle, the note's status write, allocation write and removal, and the outbound completion, all driven by `kept-settle-queued-cancel.realdb.test.ts`, which still passes. `recounted-refunded-total.realdb.test.ts` drives a void against a card ask in both orders. 62 real-database suites that touch bank transfers pass (1,043 tests).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

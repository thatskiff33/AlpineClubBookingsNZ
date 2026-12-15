## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: `reopenInTransaction#1`, global cohort (`INV-LOCK-001`). Order unchanged (`INV-LOCK-002`): `pg_advisory_xact_lock(1)`, task read, booking row (`lockBookingRowForOwnerRead`), task re-read, Payment row (`lockPaymentForRefundedTotal`, already taken for every cancellation's own hand-back by the dispute-loss branch, since `isDisputeLossHandBack` includes every `isCancellationOwnHandBack`), then the new cap reads (payment status, open hand-backs, late-cash credit, owed card refunds, payment, superseded-capture hold-back), then the claim, restore and audit. No new acquisition, key or order; registry reason text updated (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the task id; the task is re-read under the booking row, and every figure the cap uses is read after the Payment row. The task's type fields never change on a DISMISSED row.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged `updateMany` where `status: DISMISSED`; the cap refuses before it, so a refusal claims nothing, restores no debt and writes no audit row (unit test and real-database test assert all three).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last merged on the file: #5810 (INV-PAY-137 wording), #5738, #5728, #5650, #5571, #5388, #5282, #5175, #4998, #5151; #5824 merged into main and touches none of these files. Open: #5799 (organiser child refund lock entries), #5801 (lock-guard and locking-doc entries), #5820; none touches `manual-refund-task-reopen.ts`, `edit-refund-hand-back.ts` or `reopenInTransaction#1`. Counterparts holding `lock(1)`, so they cannot interleave: the appeal approval (`PUT /api/admin/refund-requests/[id]#1`), dismissal and ledger completion (`manual-refund-task-resolution.ts`), mirror completion (`group-settlement-mirror-hand-back.ts`). Refunded-total writers without `lock(1)` wait on the Payment row. Tests: `manual-refund-task-reopen.test.ts` (lock order), `advisory-lock-guard.test.ts`, `cancel-hand-back-reopen-cap.realdb.test.ts`, `stripe-dispute-late-win.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

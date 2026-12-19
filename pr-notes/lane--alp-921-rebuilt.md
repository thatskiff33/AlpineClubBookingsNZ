## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Refund appeal approval (settlement money, `INV-LOCK-001` global tier). Unchanged order: global `pg_advisory_xact_lock(1)` → the booking row (`lockBookingRowForOwnerRead`) → the Payment row (`lockPaymentForRefundedTotal`) → the status-guarded claim, then (new, same transaction) the card refund's `PaymentRecoveryOperation` insert. No new key, site or edge: the insert reads the payment's card intent without a row lock (`readRefundableCardIntentId`). Site `PUT /api/admin/refund-requests/[id]#2` (the post-commit `release_claim`) is retired from the registry: an unwritable row now rolls the claim back, so there is nothing to release.
- Immutable pre-lock key source and mutable under-lock re-read: The row's key is `refund_request_refund_<RefundRequest id>`, immutable. Under the locks the approval re-reads the request's status, the payment and its open card refund rows (`refundAppealApprovalCeiling`) before claiming, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: The `PENDING → APPROVED` `updateMany` is the claim; a lost claim returns before the plan, the row insert, the R05 and Stripe. After commit the inline attempt settles only its own row: re-plan compare-and-set while `PENDING` with no attempt, close only on the plan sent (`sentPlanRowWhere`), error text only while `PENDING`. The inline close marks each slice with its refund in the same compare-and-set (#5877 review M1), and the approval's audit row is written in the claim (M2). Proven on PostgreSQL by `appeal-card-refund-in-flight-cap.realdb.test.ts` (second approval and reopen refused while Stripe is held; two equal appeals keep their own refunds; runner replaying mid-flight, either answer first, gives one refund, one note; refusal stays owed; unwritable row rolls back; the runner-only path queues the card note once).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5829, #5810, #5738, #5728, #5650, #5571, #5388, #5382, #5367, #5282, #5793 and #5799; what each shares with this PR, one line each:
  - #5829 (ALP-907): `refundAppealApprovalCeiling` and the capped reopen of a dismissed cancellation hand-back, the two readers this now feeds; the approve route.
  - #5810 (ALP-906): the wording of the hand-backs the group mirror cap nets, in `edit-refund-hand-back.ts`, the ceiling's module; no lock or reader change.
  - #5738 (ALP-778): the four-way hand-back Dismiss, which writes the DISMISSED status the reopen reads; lock registry entries beside ours.
  - #5728 (ALP-833): the reopened hand-back's R05 in `manual-refund-task-reopen.ts`, the reopen this PR's Case B races.
  - #5650 (ALP-726): edit hand-backs closed with no Stripe record (`refundable-card-intent.ts`), the intent read the row insert uses.
  - #5571 (ALP-633): retired the pending edit-review fence; shares only the concurrency guide's sections.
  - #5388 (ALP-673): the late dispute win's hand-back reopen, the other capped reopen (named, not changed, in Case B).
  - #5382 (ALP-703): once-ever alert claims, which the lost-close alert of `pre-persisted-refund-close.ts` uses.
  - #5367 (ALP-671): refund-debt reversals moved to the merge survivor, in this route's R05 posting.
  - #5282 (ALP-677): no-intent edit refunds to bank transfer, in `payment-recovery.ts` and the ceiling's module.
  - #5793 (ALP-825): which Stripe dashboard refund paid a debt (`card-refund-dashboard-answer*`, `card-refund-failed-later.ts`, `payment-recovery.ts`). An appeal's row now exists before its refund is answered, so the dashboard matching and the runner's resend preflight can see it while the inline refund is in flight. No conflict: the inline refund is sent under the row's own slice key and metadata, so it is read as the row's own refund, never as a dashboard refund answering it; and since #5877 review M1 the row's slices are marked with that refund when it closes.
  - #5799 (ALP-889): a dashboard refund on the organiser's card answering a joiner's dead refund (`card-refund-status-sync.ts`, `payment-recovery.ts`); it reads only dead rows, and an in-flight appeal row is PENDING or PROCESSING.
  Counterparts: the recovery runner (`processPaymentRecoveryOperations`, `lossExpected` on this key; on success it now marks each slice of an appeal row with its refund, and asks for the card part's Xero note on a card payment), the cancellation door this mirrors, `reopenManualRefundTask`, the `charge.refunded` and `refund.failed` writers (unchanged; they already handle pre-persisted rows). `advisory-lock-guard.test.ts` and `lock1-transaction-budget-census.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

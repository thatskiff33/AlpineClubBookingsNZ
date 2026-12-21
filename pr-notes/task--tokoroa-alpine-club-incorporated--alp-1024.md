<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1024`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock or key; read-only addition under existing locks.
  The refund appeal approval (`PUT /api/admin/refund-requests/[id]`) keeps its order: global `pg_advisory_xact_lock(1)`,
  the booking row, then the Payment row (`lockPaymentForRefundedTotal`), per `INV-LOCK-001` (tier) and `INV-LOCK-002`
  (order); no site is added or moved, so `INV-LOCK-003`'s register is unchanged. The new read
  (`readCardPlanHeldBack`, `src/lib/card-plan-held-back.ts`) first asserts `lock(1)` is held (`assertGlobalLockHeld`),
  then is plain SELECTs: the superseded-capture hold-back (`readSupersededCaptureHeldBack`), the payment's card refund
  rows and recorded refunds (`readOpenCardRefundDebt`, #5935's one read) and its charges, in the same transaction,
  after the cap and the claim, immediately before the plan. A plan-less open row is placed in memory where the runner
  will derive it (`planCardRefundFromLedger`); nothing is written.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the request's booking, read before the transaction; every figure the plan uses (open card refund rows, recorded refunds, each charge's refunded total) is re-read under `lock(1)` and the Payment row.
  Writers of recorded refunds and charge totals hold the Payment row, so they wait. Writers that skip it (a door's or the
  runner's mark and close, which follow a refund recorded under that row; a refusal's re-key; the runner's claim or
  FAILED write) move no owed cents from one charge to another. The duplicate capture's refund row is written in the same
  transaction as its charge (`payment-reconciliation.ts`, the duplicate-capture branch of `markBookingPaymentSucceeded`,
  under `lock(1)` and the Payment row), so the approval sees both or neither.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: the PENDING -> APPROVED `updateMany` claim runs before the plan; a lost claim returns before any read added here or any Stripe call.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on the touched files: #5935 (ALP-1004), #5918 (ALP-1012), #5906 (ALP-1006), #5887 (ALP-921), #5829 (ALP-907), #5810, #5793, #5650, #5461, #5367; none assumes the approval's plan ignores open card refund rows.
  #5935 (ALP-1004, the edit hand-back cap's card part), open when the locks review read 9d438c760c, is now merged on
  main (3808f624b0) and merged into this branch with a merge commit. Both take `lock(1)`, then the booking row, then
  the Payment row, and its lock-free writers never raise the owed figure, so the two are compatible; this branch reuses
  its `readOpenCardRefundDebt` rather than adding a second payment read, and INV-PAY-118 carries both PRs' wording.
  #5933 (ALP-1023, the same duplicate-capture door's "unsettled" answer), open when this lane started, is now merged
  on main and merged into this branch; it changed only the doc comment on `inlineCardRefundFailure` in
  `pre-persisted-refund-settle.ts`, not the door's transaction or the approval's plan: no conflict. Evidence: `door-card-refund-attribution-more.realdb.test.ts`, `appeal-card-refund-in-flight-cap.realdb.test.ts`,
  `member-money-refund-appeal-merge.realdb.test.ts` and `booking-cash-evidence.realdb.test.ts` green on real PostgreSQL;
  `admin-refund-request-review-route.test.ts` pins all six cap/plan reads after the Payment row and the plan reader's `lock(1)` check before every read it makes (the superseded hold-back, the open rows and the charges; concurrency re-review R2).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

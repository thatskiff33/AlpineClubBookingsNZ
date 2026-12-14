<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-891`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved Sekreton plan for ALP-891. Two lane choices inside it, under the owner's 7 Dec 2026 instruction, not owner decisions: the organiser child-refund audit reads the child's credit rows and filters them with `isCancellationCreditRestoreRow` instead of negating `cancellationCreditRestoreWhere` in SQL, because under SQL `NOT` a null `restoredFromBookingId` compares as unknown and would drop every unmarked row, genuine account credit included; and the sandbox setup again repairs the image before installing PostgreSQL and gh (`scripts/ci/sekreton-system-packages.sh`), because this run's setup failed on the inconsistent image and the real-database tests need PostgreSQL. Also: the restore test's reader-list comment in `member-credit-booking-rows.ts` is updated although the plan left that block to ALP-890, because leaving it would name the fixed readers as marker-only; ALP-890 may need to reconcile that hunk.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The back-post keeps its per-booking transaction and its existing lock order (`lockBookingForBackPost`: global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then each member credit-ledger key, sorted, for every member `bookingsCreditRowsWhere` names, which includes an unmarked restore's member since `CANCELLATION_REFUND` rows are found by `sourceBookingId`); the only change inside it is which `MemberCredit` rows one read-only aggregate sums (`cancellationCreditRestoreWhere` in place of the marker alone). The census and the organiser child-refund audit are read-only and take no lock.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged: the aggregate still runs inside the back-post transaction after its locks, so it reads the restore rows under the same member credit-ledger locks as before.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: the back-post still posts only when its pre-commit census passes, and refuses with zero partial writes otherwise (`booking-ledger-back-post.realdb.test.ts`, the same-source non-restore case). The census and audit write nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5797 (one restore test, the helpers reused here), #5738, #5650, #5609, #5532, #5366, #5465, #5460, #5175, #4901 — none changes these locks or the restore rule. ALP-890 owns `member-money/internal/credit-posting.ts` and `ACCOUNT_CREDIT_DISPOSITION_WHERE`; neither is touched. Real-database suites: back-post, projection census and organiser child refund (76 tests) green.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

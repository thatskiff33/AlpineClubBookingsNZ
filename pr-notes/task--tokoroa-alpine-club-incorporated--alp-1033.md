<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1033`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock key and no reordering; read-only additions under the locks each writer already holds (`INV-LOCK-001` tier, `INV-LOCK-002` order).
  Doors that now read `readCardPlanHeldBack` (`src/lib/card-plan-held-back.ts`), each holding global
  `pg_advisory_xact_lock(1)` and then the Payment row (`lockPaymentForRefundedTotal`) before the read: the paid
  cancellation's claim (`booking-cancel.ts`), a booking edit's freeze (`reserveModificationRefundDebts`, reached from
  the date change, guest removal, batch modify and guest acceptance doors, each of which takes `lock(1)` itself), the
  edit financial review's card arm and the payment of a cancellation's shortfall part (both in
  `resolveManualRefundTask`, `manual-refund-task-resolution.ts`). The reader asserts `lock(1)` (`assertGlobalLockHeld`)
  and is otherwise plain SELECTs. The recovery run's first plan for a row saved without one
  (`readPlanlessRowCardPlanHeldBack`, `payment-recovery.ts`) reads under the Payment row alone, where it read the
  superseded hold-back before; it holds no `lock(1)` and takes none. The capacity race, the duplicate capture and the
  late capture's approval are unchanged. No site is added to or moved in `INV-LOCK-003`'s register; the lock inventory
  tests pass unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the booking or the recovery row read before the lock; every figure a plan uses (open card refund rows, recorded refunds, each charge's refunded total, the superseded hold-back) is read after the Payment row is held.
  Every writer that stores a card plan or moves a charge's refunded total takes the Payment row first, so a door and
  the run each read the other's committed plan. The run now also re-reads its own row under the Payment row and stops,
  using no attempt, if another run has stored its plan (the reaped-worker case the first concurrency review raised).
  The cancellation reads the superseded hold-back once, before its mirror fold, and hands that reading to the plan
  reader, so its money and its plan rest on one figure; the open rows are read after the fold. Writers that skip the
  Payment row (a close or mark after a refund recorded under it, a refusal's re-key) move no owed cents from one
  charge to another.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged claims: the cancel's status-guarded booking claim, the edit's transaction, the review task's OPEN claim and the run's claim on its row all precede or enclose the new reads, and a lost claim returns before any Stripe call.
  The edit review's new refusal (409) throws inside the task's transaction, so the task stays OPEN and nothing is
  written. The shortfall part's new refusal (409) throws before its allocation writes. The run's "plan already stored"
  stop writes nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on the touched files: #5939 (ALP-1024), #5935 (ALP-1004), #5927 (ALP-968), #5918 (ALP-1012), #5906 (ALP-1006), #5887 (ALP-921), #5829 (ALP-907), #5810 (ALP-906), #5799 (ALP-889), #5793 (ALP-825).
  #5939 added `readCardPlanHeldBack` for the refund appeal; this branch reuses it for the other doors rather than
  adding a second reader. #5935 added `readOpenCardRefundDebt`, the one read of the open rows, which now lives in the
  same module. None of the ten assumes a cancellation's, edit's or review's plan ignores open card refund rows. Open
  pull requests were not read: the sandbox has no GitHub access; the task group's shared log shows no other active
  lane on these files. Evidence on real PostgreSQL: `door-card-refund-attribution-more.realdb.test.ts` (each door,
  the run and the shortfall part), `door-card-refund-attribution.realdb.test.ts`,
  `cancel-card-refund-shortfall.realdb.test.ts`, `modification-refund-prepersist.realdb.test.ts`. The census
  `superseded-capture-planner-census.test.ts` holds every file that plans a card refund to the shared hold-back or a
  listed reason. Guide: `docs/CONCURRENCY_AND_LOCKING.md`, the ALP-1033 paragraph beside the appeal's.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

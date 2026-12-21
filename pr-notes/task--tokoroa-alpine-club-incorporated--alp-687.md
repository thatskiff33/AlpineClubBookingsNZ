<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-687`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- Four helpers that are not part of the cancellation door left
  `src/lib/booking-cancel.ts`, moved unchanged: the `booking.cancel` audit
  writer to `booking-cancel-audit.ts`, the Stripe PaymentIntent cancel helper to
  `booking-cancel-payment-intents.ts`, the two capture gates to
  `paid-cancel-capture-evidence.ts`, and the `CancelBookingResponse` type to
  `booking-cancel-result.ts`. The plan kept the whole split in one file. The
  typed phase signatures made the file longer than it is on `main`, and the
  file-size ceiling lets a file past three times its budget only stay or
  shrink, so a cohesive part had to move out first. Required by the
  file-size ceiling (owner decision recorded on #4926, which settles the
  ceiling, not this split):
  https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4926#issuecomment-6790950469
- The partner-share sweep moved into three modules (`partner-share-sweep.ts`,
  `partner-share-sweep-locks.ts`, `partner-share-unbacked-sweep.ts`), not the
  one `partner-shared-sweep.ts` that #4927 step 7 names. The code moved
  unchanged apart from imports and exports.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Behaviour-preserving split of the cancellation door (`src/lib/booking-cancel.ts`) and a verbatim move of the partner-share sweep. No writer is added, no key minted and no order changed (`INV-LOCK-001` tier, `INV-LOCK-002` order and single mint of the per-lodge key, `INV-LOCK-003` registered sites). Each of the four cancellation claims keeps its whole transaction inside one function: `cancelUnpaidBooking`, `cancelPendingBooking`, `cancelUncapturedPaidBooking` and `claimPaidCancellation`, each global `pg_advisory_xact_lock(1)` -> booking re-read -> `acquireLodgeCapacityLock` -> member-credit key where the branch restores credit -> payment row lock, as before. The advisory-lock registry and `docs/audits/lock1-transaction-budgets.md` rename the four sites from `performBookingCancellation#1..#4` to those names with the same tier, reason and budget. The partner-share prefix (`acquireFuturePartnerSharedAllocationLocks`, `acquireMemberMergePartnerSharedLodgeLocks`, `lockPartnerShareLodgesAppearedSincePrefix`) keeps global -> sorted lodges, now in `src/lib/partner-share-sweep-locks.ts`.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. `loadAndCheckCancellation` keeps the pre-lock booking read that supplies the immutable `lodgeId`; every claim re-reads the booking, payment and credit state after its locks, and the paid claim keeps the payment lock, superseded read, mirror fold and `readCardPlanHeldBack` in their original order. `bed-allocation-lock-topology-contract.test.ts` now pins, per claim function, global lock before the booking re-read before the lodge lock before the guarded write. It also reads every same-file function a claim reaches inside its transaction and fails if one takes an advisory, lodge or member-credit key, so the claim's callback stays the one place its keys are taken.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. Each branch still claims with its status-guarded `updateMany` (paid: the checked `update` and its `PartPaymentChangedError` / `CancelRefundRefusedError` catches) and returns before any side effect when the claim is lost; only a won paid claim reaches `runPaidCancellationAfterCommit` and a `settle*` function, and the dispatcher still turns a lost paid claim into the 409.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `src/lib/booking-cancel.ts`: #5949, #5927, #5918, #5906, #5829, #5788, #5650, #5609, #5574, #5447; adjacent #5939, #5935. Last ten on `src/lib/bed-allocation-lifecycle.ts`: #5175, #5099, #4888, #4066, #3480, #3135, #3124, #2892, #2753, #2738. Ledger M4 (#4516, PR #4998) is merged and this split starts from it; the lane's hold on ledger M6b/M7 work in this file was cleared on 21 Dec 2026. Open pull requests could not be listed from the sandbox (no GitHub access); the orchestrator re-checks them before ready. Counterpart tests run unchanged: `advisory-lock-guard`, `bed-allocation-lock-topology-contract`, `lock-held-export-census`, `lock-held-writer-refusal`, `lock-bound-club-zone-outside-transaction`, `review-findings-contracts`, `ledger-row-order-census`, `manual-refund-task-creation-census` and the cancellation unit suites.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. Stripe and Xero calls stay outside the claim transactions, in the same places; no extracted function moved one into a transaction callback. The Stripe PaymentIntent cancel helper now lives in `src/lib/booking-cancel-payment-intents.ts` and is still called only outside a transaction: before the never-captured claim and after the paid claim commits.

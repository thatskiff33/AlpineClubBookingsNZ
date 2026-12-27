## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Lifecycle and allocation writers take `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then the booking row, before any member locks. The officer's hold stays lodge then row. Same tiers, key mint and registered global sites (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Reacquiring the lodge in the same transaction cannot wait.
- Immutable pre-lock key source and mutable under-lock re-read: Each child, held booking or cancelled booking supplies its own immutable `Booking.lodgeId`. The hold and deletion reload under the lodge lock. Expiry rechecks the pointer, request and booking. Requester cancellation reads the held booking under global and claims the request version and status after locking its lodge.
- Status-guarded claim and proof that a lost claim runs no side effect: Each child `updateMany` tests the active statuses after locking, before reconciliation, refund work, audit or email. A hold whose booking left PAYMENT_PENDING while it waited, or that loses its PAYMENT_PENDING claim, returns 409 without auditing. Both orders run in `group-clean-up-capacity-hold-race.realdb.test.ts`. Moving the lodge lock below the child update reproduced 40P01; restoring it passed both cases.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No overlapping published branch found. #6110 supplies the hold claim. #6078, #5994, #5956, #5927, #5538, #5595, #5555, #5457 and #5388 retain their notification, child refund, cancellation, access, calendar, provider and connection behaviour. Also checked #5461, #5175 and #5099 for request parsing, transaction budgets and lock checks. No change to payment transitions, transaction boundaries or outbox timing. An old instance can still take the old order until replaced.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Did a global-lock bed reconciler caller write the booking before its lodge lock?

- Yes: `group-cancel.ts` could meet the hold on PAYMENT_PENDING. Fixed per child.
- Yes: `booking-delete.ts` (soft delete), `booking-request-quotes.ts` (requester cancellation) and `cron-quote-expiry-reminders.ts` (both expiry paths). CANCELLED and AWAITING_REVIEW exclude the officer's hold, but member merge can hold the lodge and update a non-owner reference such as `createdById`. Its skip-locked owner sweep does not protect attribution moves. Fixed all four paths.
- No: `booking-create.ts` (draft, main and child) and `booking-import/write.ts` lock the lodge before inserting new rows.
- No: `confirm-draft`, `guests`, `force-confirm` and `exclusive-hold` routes take the booking's lodge before updating it.
- No: `cron-confirm-pending.ts` takes the lodge before all five branches. `saved-card-charge-claim.ts` runs inside `runSavedCardClaimRelease`, which takes both keys before the callback.
- Yes: `waitlist.ts`, the offer pass. It locked the active lodges, but an officer can switch a lodge off with entries waiting, and an entry there was written before its lodge key. It now also locks the lodge of every entry it may offer, and the freed lodge, in the same sorted order, and reads entries only at the lodges it locked.
- No: the rest of `waitlist.ts` locks the own lodge for reversion and both confirmation outcomes, and sorted candidate lodges for expiry.
- No: the public wrapper in `bed-allocation-lifecycle.ts` writes nothing before delegating.

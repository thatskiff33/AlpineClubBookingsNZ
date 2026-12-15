## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Only the derived guest envelope changes. No night-vector reordering, pricing, price-source, schema, constraint, lock, transaction boundary/order, claim or outbox changes. Batch modification retains global `pg_advisory_xact_lock(1)` then `acquireLodgeCapacityLock`; downstream member/credit locks are untouched (INV-LOCK-001/002/003).
- Immutable pre-lock key source and mutable under-lock re-read: `modifyBookingBatch` reads immutable `lodgeId` for the lodge lock, then re-reads the booking, guests and nights under lock. That shared edit-door load (`EDIT_DOOR_BOOKING_INCLUDE`) now orders each guest's nights by `stayDate`; it is a read inside the same transaction, after the same locks, so no lock or claim changes. The envelope is still derived by date, so it does not rely on that order.
- Status-guarded claim and proof that a lost claim runs no side effect: No new transition or claim. The same guest-night replacement and guest update run in the existing transaction; the change only computes two dates from its existing input.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open #5801 (credit journal), #5800, #5799 (refunds) and #5796 do not change this envelope. Last ten merges touching the batch service, modify plan or create writer: #5788, #5783, #5650, #5637, #5634, #5571, #5555, #5515, #5510 and #5440. Guest document order, settlement and preview checks, ledger locks and post-commit work stay in place. `modifyBookingBatch` is the only production caller of `applyGuestChanges`. Its four `syncGuestNights` paths cover existing and added in-progress guests, ordinary additions and ordinary remaining guests. Only the last reproduced the failure. Sparse stays keep their gaps; no nights still means the caller's fallback dates.
  The create writer `buildGuestCreateData` also takes the first and last nights, but all four `booking-create.ts` calls and the `group-booking.ts` call use the pricing engine: `policies/pricing.ts:getGuestPricedNights` sorts explicit dates or enumerates a range chronologically. `booking-guest-stay-range-input.ts` sorts, then takes its envelope from the same helper. The other endpoints in `booking-edit-guest-ranges.ts` consume sorted combined keys or chronological held-night keys. No independent unordered writer found. The parity regression checks the actual guest update and the ordered dated prices; the real-database test compares persisted dates and money before and after the edit.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None in this change.

## Review Round (15 Dec 2026, independent Opus review of 23d1eec80f)

- F1 (Medium, wording): FIXED in dad4c9279b. The changelog no longer says the save was always refused. It says some edits failed with an error, some stays of three or more nights could have been saved with stay dates that did not match their nights, night rows and money were never affected, and whether any deployed booking holds such a range is not verified. The PR description's Data Integrity Impact says the same. No repair or production step added.
- F2 (Low, INV-SSOT, remaining inline envelope copies in `bed-allocation.ts`, `booking-exception-approval.ts`, `booking-edit-guest-ranges.ts`): queued separately by the lane.
- F3 (Nit): FIXED in d6d0a60df1. `deriveStayEnvelopeFromNights` moved into `src/lib/booking-guest-stay-ranges.ts` beside its inverse `expandStayEnvelopeToNightKeys` (that module imports only `club-time` and `date-only`, so no import cycle); `booking-guest-stay-envelope.ts` deleted; INV-MOD-004 cites the new home.
- F4 (Nit): FIXED in ba0bdee918. `EDIT_DOOR_BOOKING_INCLUDE` now loads nights `orderBy: { stayDate: "asc" }`, with a comment. The PR description's Single Source Of Truth reason is corrected: an `orderBy` keeps each price on its own row, so it is kept as defence in depth, while the envelope stays derived by date.


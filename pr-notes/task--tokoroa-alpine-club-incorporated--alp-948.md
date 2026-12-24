<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-948`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: one writer, `reverseManualBookingPayment` (a settlement-money transition), whose keys and order do not change: global `pg_advisory_xact_lock(1)`, the lodge capacity key, then the `Payment` row (`INV-LOCK-001`, `INV-LOCK-002`). No advisory-lock site is added, moved or removed, so nothing new is registered (`INV-LOCK-003`). The one change is that its `BookingEvent` marker, written best effort after the commit until now, is inserted as its transaction's last write. A mark-paid's own event is still written after its settle's commit, and is now dated by the settle's time, taken under its locks, so a reversal's marker always follows it. The reversal refuses a deposit settle, whose event keeps its own insert time.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The booking's lodge keys the capacity lock; the booking and payment are re-read under the locks. The marker is built only from those reads and from what the transaction wrote.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The guarded `payment.updateMany` and `booking.updateMany` both throw on a count of 0, before the marker is written, so a lost claim writes none. A failed insert is not swallowed and rolls the reversal back, and the officer can try again.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files are #5987, #5968, #5953, #5938, #5927, #5918, #5905, #5885, #5858 and #5788; none changes the reversal's locks. Open pull requests could not be listed from the build sandbox, which has no GitHub access. Counterpart readers: only the booking narrative uses the marker to retire a payment. The staff timeline shows it, the organiser billing repair lists it among a booking's later `CANCELLED` events, and other readers fetch it only to skip it; its type, reason, amount and snapshot do not change. An insert into `BookingEvent` takes only the foreign key's share lock on the booking row, which this transaction has already updated. In-transaction event writes with the same shape: the paid cancel (`writePaidCancellationEvent`), the confirm-pending bump and the second-instrument conflict. Tests: `manual-booking-payment.test.ts`; `manual-reversal-retrying-cancel.realdb.test.ts` runs the reversal on PostgreSQL in CI.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

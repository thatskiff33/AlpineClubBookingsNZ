<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1288`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new lock site: an officer releasing a capacity hold (`DELETE /api/admin/bookings/[id]/capacity-hold`) now takes the booking's lodge key through `acquireLodgeCapacityLock`, alone (`INV-LOCK-001`: capacity only, it moves no money and no lifecycle). The payment doors keep their locks and order, global `pg_advisory_xact_lock(1)` then lodge then member (`INV-LOCK-002`), so the release cannot deadlock with them. The payment link and the saved-card doors' own order is unchanged. `INV-LOCK-003` registers `lock(1)` sites and none is added; the new lodge-tier site is described in `docs/CONCURRENCY_AND_LOCKING.md` ("Releasing an officer's hold as a payment arrives").
- Immutable pre-lock key source and mutable under-lock re-read: The release reads only the immutable `Booking.lodgeId` before the lock and the whole booking after it. Every payment door passes `checkBedsForPayment` the booking it already re-read under the lodge key, now with `originBookingRequest`.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged guarded `updateMany` writes. A release that loses answers 409 with no audit row; a payment that loses the hold is refused, or cancelled and given back. Both orders are raced for a card capture, a bank transfer, "record as paid" and a group settle in `held-booking-pays-when-overbooked.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged across the changed source files: #6202, #6162, #6159, #6155, #6131, #6129, #6124, #6112, #6110, #6100. Counterparts read for this change: #6159 (ALP-1255, approved requests keep their beds), #6202 (ALP-1276, parked bookings hold beds and take a capture), #6124 and #6129 (group clean-up and the hold routes' guarded writes). Open #6216 and #6217 share no source file with this change; both touch only docs, `kept-change-realdb.sh` and the group clean-up race test. No schema or migration; deployed code reads every row written. During a blue/green deploy the old version keeps its old answers until it stops.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

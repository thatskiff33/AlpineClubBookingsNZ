<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1288`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The deadline job still cancels an approved, unpaid request when an officer has cut the lodge's capacity below what is booked. The plan's rule would have kept that request. The owner ratified the cancellation in [#1317](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/1317) (`INV-ADDPAY-007`), so that decision stands. Being overbooked by somebody else no longer cancels the request, as planned.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new lock site: an officer releasing a capacity hold (`DELETE /api/admin/bookings/[id]/capacity-hold`) now takes the booking's lodge key through `acquireLodgeCapacityLock`, alone (`INV-LOCK-001`: capacity only, it moves no money and no lifecycle). The payment doors keep their locks and order, global `pg_advisory_xact_lock(1)` then lodge then member (`INV-LOCK-002`), so the release cannot deadlock with them. The payment link and the saved-card doors' own order is unchanged. `INV-LOCK-003` registers `lock(1)` sites and none is added; the new lodge-tier site is described in `docs/CONCURRENCY_AND_LOCKING.md` ("Releasing an officer's hold as a payment arrives").
- Immutable pre-lock key source and mutable under-lock re-read: The release reads only the immutable `Booking.lodgeId` before the lock and the whole booking after it. Every payment door passes `checkBedsForPayment` the booking it already re-read under the lodge key, now with `originBookingRequest`.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged guarded `updateMany` writes. A release that loses answers 409 with no audit row; a payment that loses the hold is refused, or cancelled and given back. Both orders are raced for a card capture, a bank transfer, "record as paid" and a group settle in `held-booking-pays-when-overbooked.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged across the changed source files: #6202, #6162, #6159, #6155, #6131, #6129, #6124, #6112, #6110, #6100. Counterparts read for this change: #6159 (ALP-1255, approved requests keep their beds), #6202 (ALP-1276, parked bookings hold beds and take a capture), #6124 and #6129 (group clean-up and the hold routes' guarded writes). #6216 (ALP-1325, daily waitlist pass) and #6213 (ALP-1328) have since landed and are merged in; neither changes a source file this change touches. #6217 was still open when last looked at and shares only docs, `kept-change-realdb.sh` and the group clean-up race test. No schema or migration; deployed code reads every row written. During a blue/green deploy the old version keeps its old answers until it stops.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Two independent reviews, both of `c799e83da9`: capacity and lifecycle; locks and money. No fault in the payment doors or the locks. Fixed since: the capacity-cut test now allows a double bed only to a couple staying that night, counts a school hold's unnamed adults, and has a test for each sum; the bank-transfer race and the hold-placement lock are described correctly. Not changed here: correcting a name on an overbooked party still wipes its over-capacity stamp, so the deadline job can then read that party as a capacity cut and cancel the request, as it does on `main` today. That edit is ALP-1282's.

Mutation evidence (ALP-1288), each change reverted once and the named test seen red. PostgreSQL cases are in `held-booking-pays-when-overbooked.realdb.test.ts`.

- The code before this change: 25 of the suite's 49 cases, as it then stood, failed.
- Rule, "holds its beds" removed: 22 cases, and four in `payment-bed-check.test.ts`. Rule, "let in over capacity" removed: eight cases ("its beds: an over-capacity stamp"), and one unit case.
- Release's lodge lock removed: "release first" for a card payment ended `PAID` and for a group settle `CONFIRMED`, both after an audited release; `admin-capacity-hold-route.test.ts` "decides on the booking read after the lodge lock". "Record as paid" and a bank transfer lock the booking's row before they read the hold, so both stay right without the lock (three runs each).
- Each door's use of the check replaced by the bare bed count, the PostgreSQL case then the unit suite: payment link (`payment-link.test.ts`), card capture and "record as paid" (`payment-reconciliation.test.ts`), deadline job (`cron-confirm-pending.test.ts`), group settle (`group-settlement.test.ts`), bank transfer (`xero-inbound-reconciliation.test.ts`), saved card (`charge-saved-method-route.test.ts`), bank-transfer switch (`switch-to-internet-banking-route.test.ts`), pay step (`issue-2265-draft-credit-election-route.test.ts`), confirm pending guests (`admin-confirm-pending-guests-route.test.ts`). All red.
- Capacity-cut rule (`INV-ADDPAY-007`): removed, both "capacity was cut" cases; any short night read as a cut, the two deadline cases and the hut leader case; stamped bookings not set aside, the two deadline cases.
- The cut's sums, each in `payment-bed-check.test.ts`: the couples, their cap by the doubles, both being there that night, a school hold's unnamed adults, the count by night, and the request's own stamp, each removed. All red.
- The release's 503: `admin-capacity-hold-route.test.ts` "answers a retryable 503".

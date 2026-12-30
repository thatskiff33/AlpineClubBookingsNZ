<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1356`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock key, participant or order is added. The officer's review decision already takes global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock` (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins the register of `INV-LOCK-003`). `cancelBooking` is unchanged, and so is what an edit writes to a review (`INV-MOD-013`).
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key still comes from the booking's immutable `lodgeId`. The re-read under both locks (`loadPendingReviewUnderEligibilityLocks`) now also refuses a booking whose status is `CANCELLED` or `BUMPED`, through `reviewAwaitsOfficer`.
- Status-guarded claim and proof that a lost claim runs no side effect: The `updateMany` claims are unchanged and still name the review status and the booking status read under the locks. A refusal returns before the claim, so it writes no decision, audit row or email. `parked-review-edit.realdb.test.ts` commits a cancel while each decision waits on `lock(1)` and reads the review columns and audit rows back unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the review route: #6202 (parked edits, someone leaving a full lodge), #6193 (waitlist approval inside the claim), #6188 (approval payment link), #6159 (request bookings keep `PENDING`), #5461 and #5427 (request parsing, client address), #5175, #5049, #5021, #3593. On the queue filter: #5106. On cancel eligibility: #6031, #5956, #3515. None conflicts: each keeps the same two locks and claim. Counterpart: a member's cancel commits before the re-read (decision refused), or after the decline commits and before its own cancel (now the existing 409 "review recorded", not a 500). Open pull requests were not listed: this sandbox has no forge access for that. No schema or migration, and the deployed old code reads every row, because no stored value changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its named test seen red, then put back (`R` is `parked-review-edit.realdb.test.ts`, on PostgreSQL 17):
  - the ended statuses in `reviewAwaitsOfficerFilter`: 3 red in `R`, "a PENDING / PAYMENT_PENDING / PAID booking leaves the Approvals tab ...", and 2 in `booking-request-queue-where.test.ts`
  - the ended statuses in `reviewAwaitsOfficer`: 5 red in `R`, 1 in `booking-request-queue-where.test.ts`, 4 in `booking-review-notices-audience.test.tsx`
  - the route's pre-check put back to the review status alone: 3 red in `R`, "... neither decision can be made on it"
  - the check under the locks put back to the review status alone: 2 red in `R`, "a cancel that commits while the officer's REJECTED / APPROVED waits for the lock leaves nothing recorded"
  - `readBookingHasEnded` after the cancel: 1 red in `admin-booking-review-route.test.ts`, "... had already ended, so it is a benign 409"
  - reading the booking again even on a cancellation 409: `admin-booking-review-route.test.ts`, "keeps committed-rejection facts on an ordinary cancellation 409", got 500 instead of 409 when that extra read failed
  - the booking page's "You can amend the booking" line shown again: 6 red in `booking-review-notices-audience.test.tsx`
  - showing the original instruction to seek review after the booking ended: 6 red in `booking-review-notices-audience.test.tsx`, "says a %s booking ended first, and promises no decision", for owners and guests
- A test changed that pinned the old answer: `waitlist-nights-left.realdb.test.ts` let an officer approve a booking already cancelled, to clear its card. The card now goes by itself, so the same case expects the 409 and an untouched review.

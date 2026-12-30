<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1350`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The group clean-up's cancel of joiners waiting for payment (`cancelReapedChildren`), under global `pg_advisory_xact_lock(1)` alone, as before. No key, order, participant or transaction is added (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins the register of `INV-LOCK-003`). Giving beds back (`releaseSettlementChildren`, `lock(1)` then the lodge keys) is not touched. The trigger function takes no lock and reads no other row.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` needs no key source. The settlement and its joiners are read again under it, now with each joiner's review, check-in, status and deletion (`JOINER_TIME_SELECT`). The club's day is read once per run, outside every lock, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: The guarded `updateMany` still names `PAYMENT_PENDING` and the joiner's place time, and now the review status that was read (`groupPlaceUnchangedWhere`). A joiner it does not match is not recorded, emailed or counted. `group-clean-up-open-review.realdb.test.ts` holds the row, lets the clean-up read and queue, opens a review and lets go: the joiner stays and nothing is counted. The same race with an arrival time saved instead still cancels.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the three clean-up files: #6110 (the place-time guard), #6106 (the trigger), #6098 (a joiner's own window, Stuck States by the same rules), #6089 (refunded groups), #5927, #5175, #4063, #3715, #3593, #3480. On who opens or answers a review: #6202 and #6215. None conflicts. Every door found that opens or answers a review (Edit Booking, guest removal, a declined or lapsed consent, the review route) takes `lock(1)` too, so the new write condition is a second guard. ALP-986 (#6208) is open and edits the binding-races suite, the schema, the migration list and the locking guide; none of its clean-up source overlaps, by the plan's check on 31 December. Open pull requests were not listed again: this sandbox has no forge access.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Deploy overlap: with the new function installed and the clean-up code of `main`, `group-settlement-invoice-binding-races.realdb.test.ts` and `group-clean-up-capacity-hold-race.realdb.test.ts` passed as they stood (154 tests: join, claim, release, approval, hold, arrival time, dearer edit). The old and new functions were also compared over all 61,952 transitions of booking status, review status, capacity hold and price, on joiners stamped and not. They differ on 18, all an open review going to none while `PAYMENT_PENDING`, and the new stamp is the later in each.
- Every writer that sets `adminReviewStatus` to null on an existing booking, and what it is: `resolveModifyReviewUpdate` (`booking-modify-review.ts`), saved by Edit Booking and by the older guest-add route, when the party after the edit has an agreed adult; and `resolveRemovalReviewUpdate` (`booking-guest-removal-service.ts`), saved when a guest comes off, by the owner, an officer, themselves, a declined or a lapsed consent, and an adult who has agreed is left. Each changes the booking or its party. An arrival time or a payment writes neither. `booking-create-guests.ts` writes null only on a new booking.
- Mutation checks, each guard taken out once, its named test seen red, then put back, on PostgreSQL 17 (`R` is `group-clean-up-open-review.realdb.test.ts`):
  - the read condition in `joinerHasHadTheirTime`: 12 red in `R`, among them "a confirmed joiner gives their bed back and keeps their place: ..." (all five doors); 1 in `stuck-state-group-settlements.test.ts`; 5 in `group-settlement-clean-up.test.ts`
  - the review in `groupPlaceUnchangedWhere`: `R` "a review opened between them keeps the joiner"; 2 in `group-settlement-clean-up.test.ts`; 1 in `cron-group-settlement-reaper.test.ts`
  - the end at the joiner's own check-in day: `R` "no answer by the end of check-in day ..."; 1 in `stuck-state-group-settlements.test.ts`; 3 in `group-settlement-clean-up.test.ts`
  - the end at a refunded group's check-in day: `R` "the same in a refunded group ...: a joiner on nights that start as the group goes home is kept ..."; 1 in `group-settlement-clean-up.test.ts`
  - that end kept to a refunded group: `group-settlement-clean-up.test.ts` "FAILED, the group's stay from day 10 and theirs from day 20, their review open on day 11: false"
  - the trigger function put back to `20270115050000`: `R` "a member who adds an adult has 48 hours from then"
  - the event's own reason: `R` "no answer by the end of check-in day ..."
- A test changed that pinned the old answer: `group-clean-up-capacity-hold-race.realdb.test.ts` raced an approval against the clean-up's queued write on a joiner under review. The clean-up no longer queues there, so the case now shows it leaves them and the approval starts their wait again. The free-place half of that race is unchanged.

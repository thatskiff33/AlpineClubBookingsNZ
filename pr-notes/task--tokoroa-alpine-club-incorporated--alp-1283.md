<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1283`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock key, participant or order changed. `createDraftBooking` and `modifyBookingBatch` each already take global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock` for the booking's lodge (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Both new bed checks run under those locks, on the transaction's own client.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key comes from the draft's requested `lodgeId`, or the booking's immutable `lodgeId`, as before. A new draft decides its status after the locks, from `checkCapacityForGuestRanges` on each guest's own nights (`placeNewDraft`). An officer's edit of a `DRAFT` asks `assertBedsForReviewPark` for the nights the edit leaves, from the booking re-read under the locks, before anything is priced or written.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim added. The edit refuses by throwing inside its transaction before its first booking write; the real-PostgreSQL test compares the whole row before and after. A new draft with no room writes the same review columns with a different status and expiry.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed files: #6202, #6193, #6198, #6188, #6159, #6148, #6078, #6061, #6042, #6043. #6202 owns `assertBedsForReviewPark` and the same-price refusal, which are unchanged; #6193's waitlist park and #6159's request release already check beds; #6061's repeat press still stops before the new check. Counterpart writers of capacity (card capture, confirmed create, waitlist accept, force-confirm) take the same two locks. Race proof on PostgreSQL 17, two connections, both orders of the draft save against a card payment for the last two beds: four beds held of four each time (`src/lib/__tests__/parked-review-edit.realdb.test.ts`). No schema or migration; the code already deployed reads every row this writes, because a `DRAFT` with an open review already exists (#6202).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its named test seen red, then put back (`R` is `parked-review-edit.realdb.test.ts`):
  - the new draft's bed check removed: 5 red, `R` "full: it is saved without beds ...", "approved while still full ...", "the nightly clean-up removes it ...", "racing a payment for the last two beds, the payment first ...", and `admin-book-on-behalf.test.ts`
  - a draft with room no longer parked: 5 red in `R`, "room for all of them ...", "an empty lodge ..." and others
  - no expiry on a draft left without beds: 2 red, `R` "full: ..." and `admin-book-on-behalf.test.ts`
  - each child's own nights ignored: 1 red, `R` "room on the nights each child stays is room ..."
  - the officer's draft edit check removed: 3 red, `R` "changing the price ...", "changing the dates ..." and `booking-batch-review-park-beds.test.ts`
  - the old nights checked instead of the new ones: 2 red, `R` "changing the dates ..." and `booking-batch-review-park-beds.test.ts`
  - the exemption for a booking let in over capacity removed: 2 red, `R` "never refuses one let in over capacity" and `booking-batch-review-park-beds.test.ts`
  - what people are told: the card's `holdsBeds` test removed, 1 red in `booking-approvals-error-attention.test.tsx`; the route ignoring an officer's hold or a request, 2 red in `admin-booking-reviews-route.test.ts`; the member's notice removed, 2 red in `booking-review-notice-amend-copy.test.tsx`; the draft cards shown under review, 2 red in `booking-control-audience.test.tsx`; the approval email's draft wording removed, 1 red in `booking-review-approved-notice.test.ts`

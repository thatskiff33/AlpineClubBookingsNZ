<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1324`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock site, key or order (`INV-LOCK-001` to `INV-LOCK-003`). The officer's review approval already takes global `pg_advisory_xact_lock(1)` and then the lodge key through `acquireLodgeCapacityLock`. Its $0 settle, until now for waitlist stays only, now also runs for any other parked booking that owes nothing and has no payment row. Credit above the price goes back under the member's credit key, after the other two, as it does for a waitlist stay.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key comes from the booking's immutable `lodgeId`. The booking, its payment row, its booking request links and what it owes are read after the locks on the transaction's client. The club's time zone and the ledger's posting context are read before the transaction opens (`INV-LOCK-004`), now for every parked booking.
- Status-guarded claim and proof that a lost claim runs no side effect: The review claim is unchanged. PAID is a second `updateMany` guarded on the released status; a lost claim throws, so the review, the $0 payment and the credit roll back. The ledger lines and the hosting check come after it. The invoice request and the emails run after the commit. `waitlist-nights-left.realdb.test.ts` races two approvals: one 200, one 409, one payment row.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6230, #6215, #6202, #6193, #6188, #6159, #5461, #5427, #5175, #5049. #6193 (ALP-1269) wrote the waitlist settle this shares; #6202 (ALP-1276) keeps a finished stay waiting while its review is open. No schema or migration. While a deploy runs both versions, an old server still releases a free booking to PAYMENT_PENDING; the after-deploy note says how to find those. Open pull requests were not checked: this sandbox has no GitHub access.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence (ALP-1324), each guard taken out once and `waitlist-review-approval.test.ts` seen red, then put back:

- the free stay never booked: 4 red
- a payment row not leaving it out: 1 red
- a converted request's booking not left out: 1 red; one held for a request: 1 red
- something still to pay not leaving it out: 2 red
- the bed check removed: 4 red; beds asked for on every night, a finished stay included: 2 red
- a lost PAID claim ignored: 1 red
- another booking's whole-lodge hold not named as the cause of a refusal: 1 red, and 1 red in `waitlist-nights-left.realdb.test.ts`

Before the fix, seven of the ten new cases failed on PostgreSQL in `waitlist-nights-left.realdb.test.ts` and `children-need-an-adult.realdb.test.ts`: the bookings were left PAYMENT_PENDING with no payment row.

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1405`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No key or order is added (`INV-LOCK-001` tier, `INV-LOCK-002` order). `verifyAndCreateNonMemberJoin` keeps its one lodge key, and judges and parks the booking it has just written inside that transaction. `createConfirmedBooking` keeps global `pg_advisory_xact_lock(1)` then the lodge, and only adds one owed-notice row as its last write. One new site, `openJoinerReviewAtLink` (`src/lib/group-join-supervision.ts`): a joiner's payment link, before it offers a card payment, takes global then lodge, as the hold job does, and is registered in the lock inventory (`INV-LOCK-003`). Placing a waiting join's beds needs the global key, which the verify does not hold, so it runs after the commit through the existing self-locking `reconcileBedAllocationsForBooking`; the parked status holds the beds already.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key comes from the booking's immutable `lodgeId`, or the group's own lodge for a booking not made yet. At the link, the status, deletion, review, party, nights and the club's choice are all read after both locks on the transaction's client (`INV-LOCK-004`). At the verify the saved rows are re-read after the join row is written.
- Status-guarded claim and proof that a lost claim runs no side effect: The verify keeps its `updateMany` claim on an unconsumed join row; the loser throws, rolls back, and only reads where the winner's booking stands. The park is an `updateMany` guarded on `PENDING`. The link step returns without writing when the re-read booking is no longer `PENDING`, is deleted, or already has a review, so the link and the hold job never both open one. The officers' email is recorded in the transaction that opens the review and sent after the commit. A double confirm, two approvals, the link against the hold job, the link beside an approval, and an approval against the organiser's payment are raced on PostgreSQL in `children-need-an-adult-joins.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged per file, read from `main`'s history. `group-booking.ts`: #6082 #5927 #5547 #5555 #5322 #5460 #5447 #5175 #5114 #5100. `booking-create.ts`: #6230 #6221 #6214 #6193 #6061 #6043 #5927 #5788 #5555 #5447. `payment-link-intent.ts`: #6237 #6228 #6202 #5649 #5549 #5079 #4791 #4716 #4319 #4077. Officer's review route: #6236 #6230 #6215 #6202 #6193 #6188 #6159 #5461 #5427 #5175. `adult-supervision-card.ts`: #6230. `booking-review-waiting-notice.ts`: #6241. Read as they stand on `main`, not one by one; open pull requests could not be listed from this sandbox. #6241 (ALP-1385) is the helper this reuses, #6237 (ALP-1378) the bed check the link step runs just before. Counterpart writers: the hold job, the officer's review, cancel, the edit doors and the organiser's settlement, all under the global key. No schema change; the already deployed code reads every row this writes, and reads the two new email causes as the hold job's wording.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red, then put back. "DB" is `children-need-an-adult-joins.realdb.test.ts` on PostgreSQL:
  - member join not asked: 1 red (`group-late-joiner.test.ts`; DB stays green, because the create asks again and its answer is translated); that translation removed: 1 red there
  - a reason with every night covered not refused: 1 red there, 1 red DB
  - sign-up not asked: 2 red DB; asked after the email lookup: 1 red DB; naming the child: 1 red DB; any dates accepted: 1 red DB, 1 red `group-join-supervision.test.ts`
  - confirm not judged: 6 red DB; judged but not parked: 2 red DB, 1 red unit; a payment link still made: 2 red DB; officers' email not owed: 2 red DB
  - member join's email not owed: 1 red DB; the "new booking" email sent as well: 1 red DB
  - a used link always "payable": 2 red DB, 1 red unit; "ended" not said: 1 red DB, 1 red unit; dates told for a used link: 1 red DB
  - old payment link not judged before a new payment: 4 red DB, and red in `payment-link.test.ts`; before a started one: 1 red there; status and review not re-read under the locks: red there (DB stays green, because the frozen clock gives both emails one key); its email not owed: 2 red DB
  - an officer's own reason not needed on the card: 1 red DB; not checked by the route: 1 red DB, 1 red `admin-booking-review-route.test.ts`
  - member panel, status not read first: 2 red; a tick keeping the question: 1 red; sign-up page, a guest edit keeping the dates: 2 red; organiser's card, a waiting joiner not named: 2 red

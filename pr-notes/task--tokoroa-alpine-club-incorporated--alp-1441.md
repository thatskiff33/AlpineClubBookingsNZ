<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1441`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One operator command, which always rolls back (`postGroupHistory`), takes the locks the booking-ledger back-post already takes, for a whole group: global `pg_advisory_xact_lock(1)`, every lodge key sorted, every member key sorted, every Payment row, then every booking row, each in id order (`INV-LOCK-001` tiers, `INV-LOCK-002` order). All are taken in `lockBookingsForBackPost`; `lockBookingForBackPost` is the same function for one booking, so its locks and their order are unchanged. No new key. The site is registered in `docs/CONCURRENCY_AND_LOCKING.md` and `docs/audits/lock1-transaction-budgets.md` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Only the settlement's organiser booking is read before the locks, and it never changes. Which joiners the organiser paid for is read once the global key is held. The settlement, joiners, debts and journal are all read after every lock.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim. The transaction always throws its rollback, and a checksum of every table before and after a whole run is equal (`member-money-back-post-group.realdb.test.ts`, and the CI seed gate).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on these files: #6238 (merged in here: a refund the app holds is posted as money owed, not goodwill), #6261, #6262, #6263, #6258, #6256, #6255, #6247, #6246, #6244, #6208. #6247 owns the group receipt's key and #6256 and #6263 the proof of an earlier card payment; all three are used and none restated. Open: Sekreton ALP-1454 changes other functions of `organiser-child-refund-source.ts`; whichever merges second runs the other's tests. Counterpart writers raced on PostgreSQL against the run: the organiser's settle, a joiner's card refund, and the organiser's cancel, by card and by bank. Live postings are unchanged: `postGroupSettlementReceipt` gains an optional hold that only the trial passes. No schema or migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its named test seen red, then put back (`G` is `member-money-back-post-group.test.ts`, `C` is `booking-ledger-projection-census-group.test.ts`):
  - half a group (a joiner who cannot be proved no longer stops it): `G` "one joiner who cannot be proved leaves all $90.00 out ..."
  - the paid date (`paidAt` not passed): `G` "$90.00 by card, one joiner cancelled ..." and both "then by ..." cases
  - the receipt match (any receipt of the settlement accepted): `G` "a receipt under the settlement's plain key is the payment its cash leg names ..."
  - the earlier-payment rule: `C` "the earlier joiner's correct $45.00 card share is no SOURCE_DRIFT ..." and "the back-post plans no share of the later payment ..."
  - one-to-one refunds: `G` "two of one amount ... is never paired by guess"
  - the cancellation day: `G` "an organiser's cancel dates a joiner by its REFUNDED event ..."
  - the planned-refund fix: `C` "a joiner's own cancellation whose card refund Stripe fails later agrees ..."
  - extras taken off a joiner's share: `C` "an extra the organiser paid later is no part of the joiner's share ..." and `group-joiner-payment.test.ts`
  - a late payment that paid for nobody: `G` "the second made too late for anyone and given back ..."
  - a joiner paid for during the run: `member-money-back-post.test.ts` "one the organiser pays for after the run has tried the group is listed to run again ..."
  - Stripe's stored day for a card payment: `G` "a card payment is dated by Stripe's stored record of it ..."
  - a joiner whose place is free: `G` "the only payment made too late, with one joiner whose place is free ..." and `C` "a payment that does not add up is no fault of a joiner whose place is free ..."
  - a share with no line still counted: `C` "the share's own row is not a second payment with no line ..."
  - a refund the app held is never goodwill: `member-money-back-post.test.ts` "a refund the app held is money the club owed ..."
  - the database's own checks: `G` "the database's own checks run once, after the last posting of every joiner ..."

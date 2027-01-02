<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1420`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One operator command, which always rolls back (`postCreditSubject`), takes the locks the booking-ledger back-post already takes, for every member, booking and paid group one member's credit ties together: global `pg_advisory_xact_lock(1)`, every lodge key sorted, every member key sorted, every Payment row, then every booking row (`INV-LOCK-001` tiers, `INV-LOCK-002` order). All are taken in `lockBookingsForBackPost`, which gains an optional list of members. No new key. Registered in `docs/CONCURRENCY_AND_LOCKING.md` and `docs/audits/lock1-transaction-budgets.md` (`INV-LOCK-003`). A savepoint takes no lock.
- Immutable pre-lock key source and mutable under-lock re-read: What one member's credit ties together is read under the global key, then read again once every lock is held, because a credit row can be written under a member's key alone. A new member, booking or group starts the transaction again once, then is listed `LOCK_TIMEOUT`. Every figure is read after every lock.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim. The transaction always throws its rollback, and a checksum of every table before and after a whole run is equal (`member-money-back-post-credit-runs.realdb.test.ts`, and the CI seed gate).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on these files: #6277, #6278, #6273, #6276, #6272, #6238, #6261, #6255, #6256, #6248, #6245, #6247, #6246, #6244 (all merged in here). #6255 and #6272 built the booking and group trials this splits into hold, collect and judge; their tests pass. Counterpart writers raced on PostgreSQL against the run: a live credit spend, a cancel, a member merge, and a member key held past the wait limit. Live postings are unchanged: the credit doors gain an optional history that only the trial passes, and `member-money-credit-writers.realdb.test.ts` passes. No schema or migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its named test seen red, then put back (`C` is `member-money-back-post-credit.test.ts`, `G` is `member-money-back-post-group.test.ts`, `B` is `member-money-back-post.test.ts`):
  - credit as of its day: `C` "a spend draws only on credit that existed that day ..."
  - the cap at the highest charge, and the cut told by day: `C` "$120.00 spent on a $200.00 booking since cut to $100.00 is right ..."
  - the cap counts what came back: `C` "all $200.00 paid by credit, $100.00 given back ..."
  - the cut told by day for credit alone: `B` "a second collection made after the cut is explained by none of it"
  - cash after credit: `C` "credit pays first, then the card collects what it left ..."
  - the run again without what is left out: `C` "one credit row that fails rolls its booking back ..."
  - credit on a booking never sold: `C` "$20.00 spent on a booking cancelled unpaid and returned ..."
  - the second read under the locks: `C` "credit spent on another booking before the locks were held ..."
  - the balance check: `C` "credit the journal would hold at other cents than the app is never ready ..."
  - another member on the same group judged again: `G` "one joiner's credit that does not match the app leaves the group out ..."
  - what a left-out spend took is held: `C` "what a left-out spend took is held ..."
  - the least a live credit held from that day on: `C` "$100.00 on 10 June, in the live journal, ..." and "what a live give-back put back on 20 June ..."
  - a split nobody kept is never guessed, and stops later rows: `C` "a deduction that could have come from either of two credits on one note ..."
  - a Xero note that may not have been there yet: `C` "credit that has a Xero note now may have had none ..." and "a left-out deduction holds nothing of credit whose note was there by then"
  - whose request a split deduction is: `C` "a deduction part from a converted Xero document ..."
  - credit let go for one note: `C` "credit let go of a left-out booking for one note ..."
  - a write-down left out and then undone holds nothing: `C` "a write-down left out and then undone holds nothing ..."
  - a failed give-back judges its own booking alone: `C` "a give-back that fails after a spend on its booking posted ..."
  - a whole grant is not taken back while part is held: `C` "a whole grant is not taken back while a left-out spend holds part of it"
  - the reason names what is wrong with the credit a Xero note funded: `C` "an outside spend on credit a deduction of unknown split may have drawn on ..."
  - the app's own balance asked apart from the census: `C` "MUTATION: every row posted and the census content, but the app's balance a cent more ..."
  - a joiner paid for during the run: `B` "one with account credit on their place, paid for after the run ..."

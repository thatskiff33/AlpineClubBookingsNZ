<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1421`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One operator command, which always rolls back. A family's season (`postSeasonHistory`) takes the billing confirm's own order: global `pg_advisory_xact_lock(1)`, the season's key (`lockSubscriptionBillingSeason`), then each bill's row in id order (`INV-LOCK-001` tiers, `INV-LOCK-002` order). A joining fee takes the member's lifecycle key, then the fee's row, and no global key. No new key or order. Registered in `docs/CONCURRENCY_AND_LOCKING.md`, `docs/audits/lock1-transaction-budgets.md` and `advisory-lock-guard.test.ts` (`INV-LOCK-003`). Three live bodies moved into functions the trial shares (`recordInvoicePaymentsIn`, `recordJoiningFeeInvoiceIn`, `settleVoidedChargeIn`); each live caller opens the same transaction with the same locks in the same order. `recordInvoicePaymentsIn` now reads the app's payment links again under the bill's row, where the live caller used what it read before it.
- Immutable pre-lock key source and mutable under-lock re-read: The run reads which bills make one family's season, then reads it again under the locks. If a bill was added, the transaction is given up and tried once more, then listed `CHANGED_DURING_THE_RUN`. Every figure is read after the locks.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim. Both transactions always throw their rollback, and every row of every table is the same before and after two runs (`member-money-back-post-subscriptions.realdb.test.ts`).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on these files: #6273, #6276, #6272, #6238, #6261, #6257, #6255, #6256, #6248, #6245, #6247, #6244 (all merged in here). #6282 (ALP-1420, the trial for member credit), which changed the same script, lock docs and in-memory test database, is merged in here and both suites were run. Counterpart writers' suites passed on PostgreSQL: the cover check, the joining fee ledger, the subscription doors and the subscription writers. No schema or migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its named test seen red, then put back (`T` is `member-money-back-post-subscriptions.test.ts`, `R` is `old-membership-invoice-read.test.ts`):
  - bills oldest first: `T` "voided, billed again, part paid and the rest let off ..."
  - the old voided bill taken out where the newer is already posted: `T` "the newer bill is already in the journal ..."
  - always rolled back, a season and a fee: `T` "voided, billed again ..." and "LOCK_TIMEOUT ..."
  - bills read again under their locks: `T` "a bill made for the family after the run listed it ..."
  - each entry on its own day: `T` "each entry is on its own record's day"
  - a fault leaves the whole season out: `T` "JOURNAL_WOULD_NOT_PASS ..."
  - nothing excused for its age: `T` "a bill made again for a voided one that holds a mark's cash ..."
  - the cover step for past seasons, and no officer's task: `T` "a past season's voided duplicate ..." and "a family's voided bill an invoice covers only in part ..."
  - another Xero organisation's file: `T` "a file from another Xero organisation ..."
  - a file older than a payment or a void recorded here: `T` "AMOUNT_NOT_HELD: a payment recorded here ..." and "... voided here since ..."
  - a family's mark on its last day: `T` "a family marked on two days ..."
  - money after a mark: `T` "$50.00 paid in Xero after the bill was marked ..."
  - a settling day no record gives: `T` "Sam marked by hand and Kim exempt ..."
  - a voided bill asks about all it covered: `T` "a voided family bill that has let go of Sam ..."
  - a season on an invoice no bill names is counted: `T` "a bill closed as already paid because ..."
  - amount, credit and undated payment: `T` "INVOICE_AMOUNT_DIFFERS ...", "CREDITED_IN_XERO ...", "PAYMENT_DAY_UNKNOWN ..."
  - the live site is checked before the Xero login opens: `R` "is refused on an installation whose role is ..."
  - payments that cannot be relied on, in a batch and when posting: `R` "reads an invoice on its own ..." and "paid in Xero, amount not held, when its payments ..."
  - an old answer is asked again, and a refused batch one by one: `R` "an answer more than three days old ..." and "one id Xero refuses ..."
  - an unknown year-end stops the read: `R` "keeps the month the club's financial year ends ..."
  - the trial runs on a declared copy only: `C` "is refused where the installation's role is ..." and "is refused on the database a live site's .env names ..." (`C` is `member-money-back-post-command.test.ts`)
  - the read runs on the site's own database only: `O` "prints the database without its password ..." and "with no .env, as in a container ..." (`O` is `old-membership-invoice-command.test.ts`)
  - no output path inside the repository: `O` "refuses a path inside the repository, however it is written ..."
  - nothing of a damaged file is shown: `O` "says nothing of what a damaged file holds"
  - the file is for its owner alone: `O` "writes the file for its owner alone ..."
  - a member with no credit never runs every booking: `C` "--member with no credit: bills only ..."
  - a season that left a Xero-only invoice still waits, by any link, on or off: `T` "a row moved off a Xero-only invoice ...", "a row whose only trace ..." and "a season row deleted with its member's Xero contact ..."
  - a fee link turned off, a live link no fee names, and one invoice linked twice, are listed: `T` "a fee link turned off ...", "a live link the member's own fee does not name ..." and "one invoice linked to two members ..."
  - a note to look in Xero ends the run with status 2: `P` "ends with status 2, and says so, for a note ..." (`P` is `member-money-back-post-subscriptions-report.test.ts`)
  - the trial asks for the database by name when no settings file names one: `C` "asks for the database by name ..." and `site-settings-database.test.ts` "has to be typed ..."
  - a fee that would not pass the census is left out: `T` "a fee that would not pass the census ..."
  - what a failed season was for is in the left-out total: `T` "LOCK_TIMEOUT ..." and "a season that fails with one bill already in the journal ..."

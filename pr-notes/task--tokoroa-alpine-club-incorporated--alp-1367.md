<!-- This pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1367`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The group settle, a settlement-money writer in the global cohort on `lock(1)` (`INV-LOCK-001`), and the card refund reservation, which takes only the joiner's Payment row. Both keep their locks, their order (`INV-LOCK-002`) and their transactions. No lock, key, holder, transaction or provider call is added, so no site is registered (`INV-LOCK-003`). Both censuses only read.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant. Under it, `postGroupSettlementReceipt` reads the settlement's payment again and every receipt already posted for that settlement. Which payment a posted receipt was for comes from its own cash line, which never changes, not from the settlement row, which does.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is changed. The settle's own status guard still decides which delivery settles. A receipt's event key is unique, and a payment any of the settlement's receipts names is skipped. `member-money-group-refunds.realdb.test.ts` delivers the second payment twice at once and then again on PostgreSQL: one joiner settled, one receipt.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5855 and #6208 are the counterpart writers. The last ten merges on each writer or reader file, or all of them where there are fewer.
  `group-receipt.ts` and `group-receipt-census.ts`: #6208, #5855.
  `refund-family.ts`: #6208, #6103, #6027, #5887, #5653, #5366, #4998, #4820.
  `superseded-group-capture.ts`: #6208.
  `stripe-clearing-read.ts`: #5855, #5834, #5792, #5777, #5767.
  `provider-facts.ts`: #5855, #5834, #5792, #5777.
  `refund-census.ts`: #6208, #6152, #6103, #6027, #5975, #5653, #5366, #4820.
  `keys.ts`: #6232, #6208, #5829, #5855, #5788, #5777, #5766, #5767, #5653, #5627.
  `stripe-balance-classification.ts`: #5855, #5834, #5777, #5767.
  #5855 posts the receipt this keys, and #6208 reserves refunds from it; both keep their transactions and locks. #6074, #6089 and #6098 decide when a settlement moves to a new payment, and are unchanged. #6232 touches only subscription keys here.
  Open pull requests read on 31 December 2026: #6238 to #6243. None changes these source files. #6238 also edits `member-money-refunds.test.ts`.
  Compatibility: no migration, and no stored key or posted row changes. During the switch, the old version still finds a first payment's receipt under the same key. It does not know a second payment's receipt, so a refund it sends out of one is sent without a reservation, as today, and the refund census lists it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- This pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1418`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The group settle, a settlement-money writer in the global cohort on `lock(1)` (`INV-LOCK-001`). It keeps its lock, its order (`INV-LOCK-002`) and its transaction. No lock, key, holder, transaction or provider call is added, so no site is registered (`INV-LOCK-003`). The group census only reads.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant. Under it, `postGroupSettlementReceipt` reads the settlement's card intent and Xero invoice again, and every receipt already posted for that settlement. Which payment a posted receipt was for comes from its own cash line, which never changes, not from the settlement row, which does.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is changed. The settle's own status guard still decides which report of a paid invoice settles. A receipt's event key is unique, and a payment any of the settlement's receipts names is skipped. `member-money-group-refunds.realdb.test.ts` reports the paid invoice twice at once and then again on PostgreSQL: one joiner settled, one receipt.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6244 (ALP-1367) wrote the rule this extends; #5855 and #6208 are the other group writers. The last ten merges on each source file, or all of them where there are fewer.
  `group-receipt.ts` and `group-receipt-census.ts`: #6244, #6208, #5855.
  `stripe-clearing-read.ts`: #6244, #5855, #5834, #5792, #5777, #5767.
  `keys.ts`: #6244, #6232, #6208, #5829, #5855, #5788, #5777, #5766, #5767, #5653.
  `application-read.ts`: #6208, #6103, #5801, #4776.
  No other open pull request touches these five files (all open ones checked on 1 Jan 2027, New Zealand time).
  Compatibility: no migration, and no stored key or posted row changes. During the switch, the old version does not know a later bank payment's receipt, so a hand-back it completes for that joiner posts its cash without that funding, as today.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

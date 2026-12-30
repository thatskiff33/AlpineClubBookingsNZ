<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1258`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The officer's Retry of one extra (supplementary) Xero invoice, a writer of the Xero outbox. It gains one read and one refusal, and no lock changes: no new key, no new lock site and no new `lock(1)`. The Retry's claim already takes the booking changes' keys through `lockSupplementaryInvoiceAnchors`, sorted, in one short transaction (`INV-LOCK-001` tier, `INV-LOCK-002` order, `INV-LOCK-003` registered site).
- Immutable pre-lock key source and mutable under-lock re-read: The keys come from the changes the failed operation bills, fixed when it was queued. The Retry is planned once without a lock, and planned again in the claim's transaction once it holds the keys. The new check, `readOfficerMarkedMoney`, is part of that plan, so it reads the marks again there. An officer's mark is written under the same change's key, so one that commits first is seen and one still being written is waited for. A non-replayable mark on another amount that comes after the claim stands, and that Retry goes (a resolve is refused beside it): this is unchanged, and the guide tells the officer to look in Xero.
- Status-guarded claim and proof that a lost claim runs no side effect: The claim is unchanged. A refused plan writes no RUNNING row and makes no Xero call. `xero-supplementary-invoice-races.realdb.test.ts` proves it on real PostgreSQL with Xero stubbed, for a mark already there and for one written but not yet committed when the Retry starts. With the new refusal removed, both tests fail.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on the changed source files and the Retry's claim: #6153, #6149, #6138, #6111, #6096, #6077, #6069, #5769, #5309 and #5301. #6149 (ALP-1225) added `readOfficerMarkedMoney` and the rule that a share is billed alone beside a marked part; this asks the same reader from the Retry, and its test that such a share can still be retried passes unchanged. #6138 (ALP-1179) put marks under these keys. #6111 (ALP-1154) added the rule for a send Xero never answered, which is still refused first. #6096 (ALP-1125) added the claim that plans twice, kept as it is. #6153 changed how a queued gap is reported and is not affected. Open pull requests could not be listed from the build sandbox, which has no GitHub access. Old and new code together: no stored shape changes, so each reads the other's rows; until the old code stops, a Retry pressed on it is not refused.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The new check reads the database only.

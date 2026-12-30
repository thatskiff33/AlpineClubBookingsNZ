<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1325`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The waitlist job's last step runs the existing `processWaitlistForDates` transaction once per lodge per club day. No lock key, tier or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`): global `lock(1)`, then the sorted lodge keys, then the promo rows, on `LOCK1_HOLDER_TRANSACTION_BUDGET` (`INV-LOCK-006`) at the default isolation (`INV-LOCK-005`). The new writer is one `WaitlistDayPass` row, written straight after the lodge keys. The passes run one at a time, each in its own short transaction.
- Immutable pre-lock key source and mutable under-lock re-read: The job picks lodge ids from an unlocked read, which decides nothing. The club's time zone is read before the transaction (`INV-LOCK-004`) and today is worked out after `lock(1)` is held. Under the lodge keys the claim re-reads `Lodge.active`; closing a lodge takes the same key (`src/app/api/admin/lodges/[id]/route.ts`), so the answer cannot change before the commit. The candidates are read under the same locks, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: `claimWaitlistDayPass` uses an `updateMany` guarded on `clubDay < today`, or a first insert with `skipDuplicates`. A caller that changes no row returns before it reads a booking, so it offers and sends nothing. The claim commits or rolls back with the offer. `waitlist-day-pass.realdb.test.ts` forces two copies of the job to overlap on PostgreSQL and sees one offer; it also sees that a failed pass and a lodge closed while the pass waits both leave no row, and that the next run offers.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on `waitlist.ts`: #6202, #6193, #6173, #6148, #6128, #6124, #5927, #5555, #5453, #5468. On `cron-waitlist.ts`: #6193, #5468, #5441, #5175, #5049, #3593, #3124, #2600, #1914, #1284. #5441's rule that a failed pass is counted, never retried in the run, and fails the job is kept, and the daily pass has its own count beside it. #6193's nights-left rules and #6173's and #6124's lodge choices are used unchanged. Open: #6214 (ALP-1363) also edits `waitlist.ts` and five of the same documents; `main` has to be merged in after it lands and the size allowance restated. Counterpart writers: the lodge route above, and `expireStaleOffers`, whose passes take no claim. The migration only adds an empty table the previous release never names.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

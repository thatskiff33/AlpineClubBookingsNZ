<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1263`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription billing. No key is added, moved or reordered (`INV-LOCK-001` to `INV-LOCK-003`). `confirmSubscriptionBillingPreview` still takes one advisory key, the season key from `lockSubscriptionBillingSeason`, before anything else.
  What changes is how it, and the default row for a new lodge account, find or add a member's season row: one `INSERT ... ON CONFLICT DO NOTHING` and then a read, in `ensureMemberSeasonSubscription`, instead of an `upsert` with an empty `update`. Prisma sent that as a read and then an insert, so a row saved in between failed the whole transaction on the unique key (P2002).
  The writers it meets, the Xero membership check and an officer's manual paid mark, take no season key; nor do the seasonal-assignment reconcile, a void release and the invoice worker. The new statement waits for any of them that has not committed, then reads the row it saved. The old insert waited for a row being added and then failed. Waiting for a CHANGE to a row already there is new: a confirm can now queue behind an assignment save or roll-forward chunk that holds `lock(1)`, inside its own 60 s budget, and one that runs out answers the existing 503 with nothing billed.
  That wait cannot close a circle. A transaction that adds a season row adds one member's only; the ones that touch several members' rows (the assignment reconcile and the liability clear-up) only update them, which neither meets a row the confirm has added and not saved nor conflicts with its foreign-key locks; and none asks for the season key after a season row. The confirm never updates a season row, and adds rows in the same order as before. No row lock is taken: a paid mark or an invoice link that lands after the read is the ordinary order of billed first, then paid.
- Immutable pre-lock key source and mutable under-lock re-read: The season year comes from the preview and does not change. Under the key the confirm rebuilds its preview, as before. It now also judges each season row as it stands when found: PAID, or on a Xero invoice, with no active coverage, refuses the confirm. That closes the gap for writers without the key, including a row that existed before and was marked paid after the in-transaction preview.
- Status-guarded claim and proof that a lost claim runs no side effect: No status claim is added. The refusal throws inside the transaction, so no charge, coverage claim, season row or audit entry is kept, and invoices are queued only after the commit. The race suite checks that nothing was billed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `membership-subscription-billing.ts`: #5927, #5632, #5547, #5555, #5463, #5322, #5119, #4496, #4135, #3994. On `member-subscription-defaults.ts`: #5927, #5926, #5632, #5547, #5485, #5322, #3124, #2183, #2155, #944. On the season key: #6154, #5632, #5322. All reuse the season key as it stands; none adds a second way to find a season row.
  Open: #6155 (ALP-1198) changes the age-up credit, the credit note and the subscription invoice files, none of which this touches. #6168 (ALP-1279, merged 29 Dec 2026) changes the family sections of the locking guide and is merged in.
  Counterparts read: the Xero membership check, the manual paid mark, the ALP-1253 Xero-link flush, the liability clear-up, the exception refresh, the age-up adjustment and the charge close. Test: `subscription-flush-confirm-races.realdb.test.ts`. Old and new code can run side by side: keys and row shapes are the same, and an old instance only keeps the old, rare failure.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

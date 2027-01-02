<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-989`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock key, tier, order, budget or registered site changes (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The offer pass still writes the member's owed notice with the same single insert, under global `lock(1)` and the sorted lodge keys it already holds; the row's payload now also carries the offer's original deadline. `restartWaitlistOfferWindow#1` still takes `lock(1)`, then the booking's own and the offered lodge's keys in sorted order.
- Immutable pre-lock key source and mutable under-lock re-read: The restart still reads the two lodge ids under `lock(1)` and re-reads the offer after the lodge keys. The original deadline comes from the owed notice, which is written once with the offer and whose payload nothing updates, so reading it before the transaction cannot be stale.
- Status-guarded claim and proof that a lost claim runs no side effect: The restart's `updateMany` is still guarded on `WAITLIST_OFFERED`, the offer's `waitlistOfferedAt` and its original deadline; only where that deadline comes from changes. A lost claim still answers `moved-on` and sends nothing. `waitlist-owed-notices.realdb.test.ts` shows on PostgreSQL that an offer made under 24 hours and swept under 48 restarts once, and that a second sweep does not move it again.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on the two source files: #6262, #6230, #6214, #6193, #6173, #6163, #6093, #6083, #5927, #5584. None reads the member notice's payload except for the count of guests taken off (#6193), which is kept beside the new field. Merged into this branch since it was built: #6279 to #6288. Of these only #6280 (ALP-1442) and #6285 name a waitlist source file: #6280 changes which free booking an officer's approval may settle (`waitlist-review-approval.ts`) and #6285 a comment in `waitlist-return-contract.ts`; neither makes an offer, writes its deadline or reads its notice. Open on 3 Jan 2027: #6289 (ALP-974), #6290 (ALP-961) and #6291 (ALP-979); none changes a waitlist, owed-notice or email source file. During a blue-green switch, the old release ignores the new field, and a notice the old release wrote has none, so the new release works the deadline out from today's window, as the old one does. Counterpart writers of the deadline (the offer pass, `expireStaleOffers`, the confirms and the reverts) are unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

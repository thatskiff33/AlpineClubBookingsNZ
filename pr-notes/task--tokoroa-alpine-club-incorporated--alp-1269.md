<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1269`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The new `WaitlistMinimumStayPolicy` table: one answer for the club and one for each lodge, in the owner's words "a setting the admin of each club/lodge chooses. Default to offering the 2 nights." Decided at https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8173236952
- The new `Booking.waitlistRequestedCheckIn` and `Booking.waitlistOfferMinimumStayBasis` columns: the first keeps the date the member asked for once the stay is shortened, the second stamps the setting an open offer was made under. Both carry out the same decision: https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8173236952
- The new invariant `INV-CAP-044` (only the nights left are offered, priced and booked, by hand too): https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8173236952

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock key is added, removed or reordered (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The offer pass, both accept paths and force-confirm shorten and reprice the entry inside the transactions they already ran: global `lock(1)`, then the sorted lodge keys, then the promo rows. The new setting's `PUT` takes the existing minimum-stay policy-set key, as the policy writes beside it and the configuration import do.
- Immutable pre-lock key source and mutable under-lock re-read: Key sources are unchanged. The club's time zone is read before the transaction (`INV-LOCK-004`) and today is worked out after `lock(1)` is held. An accept's minimum-stay check still runs before the transaction, on an unlocked read; the locked read then compares the dates and the stamp with it (`sameOfferTerms`) and answers `CONFIRM_RETRY` if they moved.
- Status-guarded claim and proof that a lost claim runs no side effect: Every claim keeps its guarded `updateMany`. An accept that finds a night has passed commits the shorter stay, books nothing and sends nothing. `waitlist-nights-left.realdb.test.ts` checks on PostgreSQL that two accepts at once book once and that a second accept books at the price shown.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on `waitlist.ts`: #6173, #6148, #6128, #6124, #5927, #5555, #5453, #5468, #5447, #5441. On `waitlist-cross-lodge.ts`: #6163, #6128, #6082, #5927, #5555, #5468, #5424, #5175, #4737, #3921. On force-confirm: #5457, #5461, #5175, #4739, #3921, #3593, #3480, #3124, #2855, #2618. On the accept route: #6156, #5809, #5453, #5175, #4739, #4684, #3921, #3593, #3480, #2661. #6163's offer return and #6156's hosting retry are kept as they are. The migration only adds a table, an enum and two nullable columns, so the previous release keeps running. An offer it made has no stamp, which reads as the nights asked for, so it is never refused for a setting it was not made under.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

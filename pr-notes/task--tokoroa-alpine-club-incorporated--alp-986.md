<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-986`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The database migration and the new invariant (`INV-MONEY-058`) are part of the approved ledger design. The owner approved that design on #4461: https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461#issuecomment-6472418322
- Build plan step 3's gate is read as "no missing receipt for a group paid since M6a's deploy". The owner had already decided on #4518 that older groups wait for M9: https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4518#issuecomment-7814585461
- A dismissed group organiser hand-back needs no new posting, because the code already refuses that dismissal. Dismissing raced cash posts nothing and leaves the debt open, as the owner decided on #4516: https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6568562284

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement-money writers in the global cohort, on `lock(1)` (`INV-LOCK-001`), plus the reservation step on the Payment row alone. No writer's order changes (`INV-LOCK-002`), and no advisory key is added. The new holder takes global, booking row, then Payment row. A joiner's refund debt posts inside its door's own transaction, in the order that door already took its rows: the joiner's own paid cancel takes the Payment row before it first writes the booking row, as it did before, and both are under `lock(1)`.
  One `lock(1)` holder is added and registered (`INV-LOCK-003`): `reserveSupersededGroupRefund#1` in `superseded-group-refund-journal.ts`. It is a short transaction the Stripe webhook runs before it refunds a group payment that settled nothing. It takes `lock(1)`, the organiser's booking row, then their Payment row, on `LOCK1_HOLDER_TRANSACTION_BUDGET`.
  A joiner's refund debt, its refund, a failed refund and a hand-back's payment post inside transactions that already hold `lock(1)`. The reservation before a joiner's card refund takes only that joiner's Payment row.
  Completing a group organiser's hand-back takes the joiners' booking rows in id order, then each Payment row as its share posts.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant. The journal's posting context is resolved before each transaction (`INV-LOCK-004`). Under the lock, the new holder reads again whether the payment now pays a group, and whether the group's posted receipt names it. The debt posts for the amount on the row that was just written, after any clamp. Every reservation reads the joiner's live credit again under the Payment row.
- Status-guarded claim and proof that a lost claim runs no side effect: No existing claim is changed. Each posting has one event key (Stripe's refund id, the payment intent, or `<task>:<booking>`), so a repeat posts nothing. A refund whose reservation is refused is never sent to Stripe. If the group is settled first, the new holder answers `group-paid` and nothing is sent. If the group is settled second, it takes off what the holder posted before its own receipt posts.
  Proven on PostgreSQL in `member-money-group-refunds.realdb.test.ts`: two joiners refunded at once from one payment, two refunds racing for one joiner's share, and a payment that settled nothing and then pays its group.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merges on each main file, of which #6124, #5994, #5855, #5799, #4901, #6074, #6089 and #6152 matter to these locks.
  `group-cancel.ts`: #6124, #5994, #5927, #5538, #5388, #5175, #5100, #5049, #4901, #4636.
  `group-settlement.ts`: #6202, #6098, #6089, #6074, #6064, #5855, #5175, #5140, #4716, #4636. #6202 adds a review check before confirming children and changes no refund lock or settlement claim. The #6098 reuse and give-back checks still decide which intent can settle. The journal rechecks paid status under the same global lock.
  `group-organiser-hand-back.ts` (all four merges): #5926, #5175, #4307, #4063. The same guarded write retains each joiner's transaction allocation.
  `manual-refund-task-hand-back-journal.ts`: #6112, #6109, #5998, #5829, #5738, #5728, #5574, #5388, #5366, #4998. Completion reads that allocation without allocating again or changing the task claim.
  `organiser-child-refund.ts`: #5994, #5799, #5363, #5175, #4138, #4073, #4035, #3920, #3921, #3893.
  `organiser-child-refund-executor.ts`: #6049, #6047, #5799, #5175, #4901, #4141, #4105, #4073, #4035, #3920.
  `stripe-webhook-service.ts`: #6152, #6089, #6074, #6049, #5971, #5968, #5855, #5793, #5549, #5505.
  `payment-transactions.ts`: #6152, #6112, #6088, #6049, #6053, #6027, #6006, #5986, #5982, #5953.
  The ones whose locks matter here: #6124 set the order in which a group cancel takes its keys, and no key is added or moved. #5994 sizes a joiner's refund, and the debt posts for that size. #5855 posts the group's receipt, and the unwind runs before it. #5799 and #4901 close a joiner's dead refund, and the same transactions now post it. #6074 and #6089 decide when a group payment is refunded and when beds are released, and both answers are unchanged. #6152 changed the reservation step this one reuses.
  ALP-981 (#4292) will edit the same lines in `group-cancel.ts`. It had not started, so this goes first.
  Compatibility: the migration replaces two function bodies, not tables or signatures. The original implementation reported an old-code PostgreSQL rehearsal; this is not a test result on the review head. Counterpart tests include `advisory-lock-guard`, `advisory-lock-isolation-census` and `card-refund-obligation-census`.
  Merged since and brought in: #6202 (above), #6193 (registers a waitlist writer in the same journal census), #6205, #6206 and #6207 (none of these senders). Open pull requests were last inspected on 30 December, from their merge refs; conflicting ones without a merge ref were not visible.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1371`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

<!-- Changed after the independent money review of b0d1d090c7. Five existing tests pinned the old part-loss rule (a loss
     comes off the shared note first) and were changed to the exact figures: in `shared-note-decision.test.ts` the cases
     "no hand-back at all", "only $20 lost" and "a hand-back the member declined"; in
     `shared-note-cancellation.realdb.test.ts` the "$20 loss while A is live" limit ($380, now $400) and "the same $20, A
     cancelled first" (B now counts $0 from the start). The other cases of that unit table were rebuilt with them. -->

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock, key or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`), and no lock site is registered (`INV-LOCK-003`). One existing writer, the dispute webhook (`stripe-dispute.ts`, whose WON event takes `lock(1)` then the dispute row, as before), now calls the existing lock-free recount `recountAfterCardReturn` after its own commit. It is added to the caller list in `docs/CONCURRENCY_AND_LOCKING.md`. A cancellation calls nothing new: what the booking holds for its note is the same before and after it, bar credit a part-refund cancellation keeps, which can leave B short until A's refund by hand is closed (a stated limit). The new read of a charge's lost disputes (`lossWithinOwedCardRefundsCents`) takes no lock, like the reads beside it.
- Immutable pre-lock key source and mutable under-lock re-read: The recount starts from the payment id stored on the dispute. It reads everything else after the commit, and writes through its existing claim on each recipient's `Payment` row (status, totals, `updatedAt`), re-running once when that claim is lost.
- Status-guarded claim and proof that a lost claim runs no side effect: The dispute recount runs at every delivery of a closed dispute, and the same stored rows give the same figure, so a replay moves nothing (tested with a repeated late win).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merges on `stripe-dispute.ts` (all there are): #6145, #5388, #5151, #5061. On `card-anchor-held.ts`: #6209. On `shared-note-recount.ts`: #6209, #6197, #5647. On `paid-cancellation-money.ts`: ALP-1060, ALP-1048, and epic #3813 before them. Open pull requests checked on 2 Jan 2027 change none of the source files changed here. #6263 is the nearest: it changes how a joiner's refunds are counted (`organiser-child-refund.ts`), which this reads, and adds a test of `readCardAnchorHeldCents` whose double already answers the hold-back by charge. #6255, now merged, renames how `manual-refund-task-hand-back-journal.ts` words a withdrawal, not the loss allocation this reads.
  Counterparts: a hand-back closed or reopened already recounts after its commit. Reducing one by a lost dispute still recounts nothing, because what is owed falls by what gone back rises, and an edit's refund raised after a loss recounts nothing either; the tests run a recount after each and find the same figure. A cancellation committing under the recount, which read the booking as live, still gives the right figure (unit test). `shared-note-cancellation.realdb.test.ts` runs the real webhook recorder, cancellation, reduction, dismissal and late win on PostgreSQL 17. There is no migration. While the old version still serves, a dispute it records does not recount the other booking; that booking's next recount does.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

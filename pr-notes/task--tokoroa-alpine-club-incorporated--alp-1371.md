<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1371`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock, key or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`), and no lock site is registered (`INV-LOCK-003`). Two existing writers call the existing lock-free recount `recountAfterCardReturn` after their own commit: the dispute webhook (`stripe-dispute.ts`, whose WON event takes `lock(1)` then the dispute row, as before) and a cancellation of a card booking with a dispute (`booking-cancel.ts`, `lock(1)` then the payment row, as before). Both are added to the caller list in `docs/CONCURRENCY_AND_LOCKING.md`.
- Immutable pre-lock key source and mutable under-lock re-read: The recount starts from the payment id stored on the dispute or claimed by the cancellation. It reads everything else after the commit, and writes through its existing claim on each recipient's `Payment` row (status, totals, `updatedAt`), re-running once when that claim is lost.
- Status-guarded claim and proof that a lost claim runs no side effect: A cancellation that loses its claim returns 409 before the recount. The dispute recount runs at every delivery of a closed dispute, and the same stored rows give the same figure, so a replay moves nothing (tested with a repeated late win).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merges on `booking-cancel.ts`: #6208, #6193, #6198, #6173, #6053, #6031, #5994, #5982, #5975, #5956. On `stripe-dispute.ts` (all there are): #6145, #5388, #5151, #5061. On `card-anchor-held.ts`: #6209. On `shared-note-recount.ts`: #6209, #6197, #5647. Open pull requests could not be listed from the build sandbox.
  Counterparts: a hand-back closed or reopened already recounts after its commit. Reducing one by a lost dispute still recounts nothing, because what is owed falls by what gone back rises; the test runs a recount after the reduction and finds the same figure. `shared-note-cancellation.realdb.test.ts` runs the real webhook recorder, cancellation, reduction, dismissal and late win on PostgreSQL 17. There is no migration. While the old version still serves, a dispute it records does not recount the other booking; that booking's next recount does.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1354`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Bed-allocation writer (lifecycle reconcile and Run Auto Allocation). No key, order or participant changed: global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock` (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). The new pass over the linked half runs inside `reconcileBedAllocationsForBookingWithLodgeLockHeld`, after its two held-lock assertions, takes only a half at the same lodge, and takes no lock itself.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key still comes from the booking's immutable `lodgeId`. The linked half, its status, review, nights and beds are read under both locks, after the first booking's beds are written.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The linked half goes through the same `autoAllocateMissingBedNights`, with its write-time re-checks (`dropAllocationRowsForUnallocatableBookings`, custodian, whole-lodge and occupied bed-nights) and `skipDuplicates`. The displacement write now also settles planned moves against the surviving rows (`settlePlannedMoves`), from one read of the touched room-nights on the writing client, under the same locks; a move or row it drops is neither written nor audited.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged across the changed source files: #6124, #6028, #5956, #5927, #5926, #5833, #5809, #5572, #5586, #5555. Older ones on the bed-allocation files: #5175, #5099, #4888, #4066, #3906, #3480. #6202 (ALP-1276) merged while this was in review and is merged in here; it changes none of these files, an unparked booking under an open review still holds no capacity (`INV-MOD-013`, `INV-CAP-004`), though it may be given provisional beds like any unpaid booking, as its own reconcile already did, and its `parked-review-edit` realdb suite passes with this change. `bed-allocation-removal-races`, `-shared-double`, `-lock-held` and `-linked-halves` realdb suites pass together on PostgreSQL 17. No schema or migration; deployed code reads every row written.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence for the beds review (ALP-1354):

- `bed-allocation-linked-halves.realdb.test.ts` on PostgreSQL 17: the pre-fix code failed eight cases. Requiring the exact bed again failed room clearance for a split pair, a single unpaid booking and a manually placed child. Removing whole-stay party protection cost the parents their beds. Removing the free-space preference separated the pair. Restoring the review skip failed the other-half pass. Removing the lodge comparison failed the all-lodges preview. With the guards restored all 24 cases passed.
- `bed-allocation-linked-halves.test.ts`: removing the per-night party check failed the one night only the parents blocked.
- `bed-allocation-planned-moves.test.ts`: matching by room alone moved both bookings when only one was needed. Removing the exact bed reason lost an adult's required move. Dropping whole-stay grouping split the stay. Removing the destination or final room check admitted a newcomer when the child could not move or the plan missed a child.
- `bed-allocation-linked-halves.test.ts`, a paid adult and their own unpaid half: without the second search the adult got no bed; searching the own half first took it while a stranger's unpaid bed was there; letting a child search it evicted the child's parents.
- `bed-allocation-lifecycle.test.ts`: writing `writable` in place of `settled.rows` wrote both nights of a stay when another party's child had taken one, and failed the partial-drop case.

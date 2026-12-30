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
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The linked half goes through the same `autoAllocateMissingBedNights`, with its write-time re-checks (`dropAllocationRowsForUnallocatableBookings`, custodian, whole-lodge and occupied bed-nights) and `skipDuplicates`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6124, #5956, #5926, #5833, #5175, #5099, #4888, #4066, #3906, #3480. Open: #6202 (ALP-1276) changes none of the bed-allocation files; its rule that an unparked booking under an open review holds no beds is honoured here. `bed-allocation-removal-races`, `-shared-double`, `-lock-held` and `-linked-halves` realdb suites pass together on PostgreSQL 17. No schema or migration; deployed code reads every row written.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

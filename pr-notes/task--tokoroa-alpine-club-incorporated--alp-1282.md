<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1282`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The batch booking edit (`modifyBookingBatch`). No key, order or participant changed: global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then member keys (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Only which columns its existing booking update writes changed: a price-preserving edit no longer writes `capacityOverriddenAt` or `capacityOverriddenByMemberId`.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The edit writes less than before, so it cannot overwrite a stamp another writer set.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim or side effect was added.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `booking-batch-modification-service.ts`: #6202, #6193, #6159, #6148, #6078, #6042, #5927, #5788, #5783, #5650. #6159 (ALP-1255) made this exception for unpaid approved requests and this widens it; #6202 (ALP-1276) added the review-park bed check, which already skips a stamped booking. Unmerged work read in Sekreton: ALP-1283 (edits other lines of the same file) and ALP-1288 (moves the readers of the stamp, not its writers). Open GitHub PRs were not inspected: this sandbox has no GitHub access. No schema or migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

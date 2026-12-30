<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1360`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Bed-allocation writer (`applyBedAllocationMove`). No key, order or participant changed: global `pg_advisory_xact_lock(1)`, sorted `acquireLodgeCapacityLock`, member-lifecycle keys, member-partner-link keys, then allocation rows (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Only the room-mix refusal's reading of "different booking" changed.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The three added booking columns (owner, parent, Group Trip join) are read by the same queries, so the authoritative re-read under every lock carries them. A change to them that alters the answer alters the conflict list, which the preview digest already covers. A member merge does not take the global key and can change a booking's owner beside a move; a merged joiner keeps its join row, so it stays a separate party either way.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A preview whose digest no longer matches, or that has a conflict, is refused before the first write; the reviewed update's row count is still checked in the same transaction.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Every merged PR that touched `bed-allocation-move.ts` (eight): #6211, #5926, #5833, #5457, #5175, #3832, #3370, #2641. The two most recent others on the sibling bed-allocation files: #6124, #5956. Open PRs were not inspected: this sandbox has no GitHub access. The counterpart is #6211 (ALP-1354), whose `splitBookingParties` this reuses. No schema or migration. The preview digest has the same fields, so a preview opened before the deploy is refused as stale only if its conflicts changed.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence (ALP-1360), `bed-allocation-move.test.ts` and `bed-allocation-linked-halves.realdb.test.ts` on PostgreSQL 17, 55 of 55 passing with the change in place:

- Old check restored (compare booking ids): both "an officer can move" cases and "accepts the linked half's adult" failed.
- Mix refusal turned off: 11 cases failed, including the unrelated booking, the group-trip organiser, and the cancelled and deleted halves.
- Live-booking filter removed: the cancelled and deleted half cases failed.
- Group Trip join row ignored: both merged-joiner cases failed.
- Owner ignored: both cases of a joiner under another member failed.

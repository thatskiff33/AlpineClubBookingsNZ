<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1384`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The batch booking edit (`modifyBookingBatch`), the date edit and the officer date shift (`modifyBookingDates`, `adminShiftBookingDates`), and the guest add (`POST /api/bookings/[id]/guests`). No key, order or participant changed: global `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then member keys (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Only what the existing booking update writes to `capacityOverriddenAt` and `capacityOverriddenByMemberId` changed: a work-party correction that checks no beds no longer writes them, and a guest add that fits now clears them. The date edit and the shift write what they wrote before.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The guest add clears the approval in the same transaction, under the same lodge lock, as the bed check that found room.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim or side effect was added.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6230, #6221, #6208, #6225, #6202, #6193, #6159, #6156, #6151, #6148. #6225 (ALP-1282) made a price-preserving edit leave the approval, and this puts that rule, #6221's officer edit of a draft and the correction behind one answer. Readers of the approval: `checkBedsForPayment` and `bedsLostToCapacityCut` (every payment door and the deadline job), `requestBedsAtRelease`, `reviewParkLacksBeds`, the waitlist review approval and the whole-lodge hold's conflict list; none changed. Open PRs on 1 Jan 2027 (#6238, #6239, #6245, #6247, #6248, #6249, #6250): none changes a writer file this one changes. No schema or migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

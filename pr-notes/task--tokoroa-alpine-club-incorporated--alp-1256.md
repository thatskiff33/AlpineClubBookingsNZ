## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A: no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Both date writers keep the global `pg_advisory_xact_lock(1)` then `acquireLodgeCapacityLock` for the booking's lodge. The separate offer transaction still takes the global key then sorted lodge keys. No tier, order or site changes (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The immutable booking lodge ID chooses the key. Both writers compare the locked booking with a final read of its saved guest nights under the same locks. Neither uses the pre-lock row for occupancy.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim changes. Only a committed result can start a pass. The pass re-reads WAITLISTED candidates under its own locks and checks the whole stay before offering. A rollback or an edit freeing nothing starts no pass. An entry with a live offer holds no bed, but the nights an edit takes off it go back to the queue, as on a cancel. A date change starts it in a `finally` after its payment steps, as the batch edit does, so a step that throws after the commit does not lose it.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6148 supplied the guest-removal and batch-edit rule reused here. #6128 and #6124 set destination eligibility and lock coverage. #6086, #6042, #5927, #5788, #5650, #5637 and #5634 leave the same pricing, settlement, notification and outbox boundaries in place. No overlap found in visible branch heads, including #6120. ALP-1226 and ALP-1249 remain in the backlog. `booking-edit-waitlist-pass.realdb.test.ts` exercises both date writers and the real offer transaction. ADR-004 and the [owner's decision](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/1566) retain club-wide join order; `INV-CAP-041` and `INV-CAP-042` are unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

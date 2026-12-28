<!-- ALP-1211: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1211`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the waitlist offer pass (`processWaitlistForDates`) and the officer's return to waitlist. The tier is unchanged (`INV-LOCK-001`). The order is unchanged (`INV-LOCK-002`): `pg_advisory_xact_lock(1)`, then the per-lodge capacity keys in sorted order. Before booking rows, the offer pass locks every active lodge, the freed and default lodges and every candidate home, including a closed home with an open alternate. No key or lock site is added (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: lodge ids choose the keys. The lock query and the read after locking share `waitlistCandidateWhere`. The latter reads only locked homes and checks the destination is open. The club's cross-lodge order setting is read after the locks too, now also when the lapsed offer was for another lodge, because that lapse's place in the queue depends on it. That is a plain read of a setting, and takes no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The offer pass reads `WAITLISTED` entries and writes the offer in one transaction under `lock(1)`, and its email still goes out after commit. The return to waitlist keeps its guarded claim and makes one more read after it, in the same transaction.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten on `waitlist.ts` and `waitlist-queue.ts` are #6124, #5927, #5555, #5453, #5468, #5447, #5441, #5424, #5175 and #3921. The #6124 lock boundary remains, #5424 order and #5441 rotation use the same join time even if a lapse disappears, and #5447 notice delivery stays after commit. #6082 on cross-lodge confirmation does not change the offered-lodge check. Open PR refs #6121, #6136, #6138 and #6139 overlap only in the two shared guides and advisory-lock inventory, not the writers. `waitlist-queue-position.realdb.test.ts` blocks the pass on the closed home key and exercises the replacement booking.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

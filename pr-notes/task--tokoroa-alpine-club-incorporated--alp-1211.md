<!-- ALP-1211: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1211`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the waitlist offer pass (`processWaitlistForDates`) and the officer's return to waitlist. The tier is unchanged (`INV-LOCK-001`). The order is unchanged (`INV-LOCK-002`): `pg_advisory_xact_lock(1)`, then the per-lodge capacity keys in sorted order. The offer pass locks every active lodge plus the freed and default lodges. It no longer locks other inactive lodges, because it can no longer make an offer to an entry there. No key or lock site is added (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: lodge ids choose the keys. After the locks, the pass reads candidates only at the lodges it locked, and that read also requires each entry's lodge to be active. Alternate lodges are read under the same locks, and only when active. The club's cross-lodge order setting is read after the locks too, now also when the lapsed offer was for another lodge, because that lapse's place in the queue depends on it. That is a plain read of a setting, and takes no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The offer pass reads `WAITLISTED` entries and writes the offer in one transaction under `lock(1)`, and its email still goes out after commit. The return to waitlist keeps its guarded claim and makes one more read after it, in the same transaction.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the waitlist queue's own files are #6124, #5927, #5555, #5463, #5457, #5453, #5468, #5447, #5441 and #5424. The two screens this one words last changed in #6109, #6093, #6083, #6041 and #6028, none of which touches the queue, a lock or a transaction there. #6124 (ALP-1197) made the pass lock the lodge of every entry it can write. That still holds, and the real-PostgreSQL suite `waitlist-queue-position.realdb.test.ts` fails if candidates are read at unlocked lodges. #5424 and #5441 set the queue order and the lapse order. Neither order changes, but a lapsed offer's pass now starts after the lapsed entry's join place even when that entry is paused and so not in the list, which is what `INV-CAP-042` already said. The other open PRs on 27 December 2026 were #6129, #6121 and #6112. None changes a source file this one changes: they share only `docs/CONCURRENCY_AND_LOCKING.md`, `docs/STATE_MACHINES.md` and one test file. #6112 has since merged and is in this branch.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

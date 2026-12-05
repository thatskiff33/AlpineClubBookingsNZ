<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-788`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock, lock key or acquisition order (`INV-LOCK-001`/`INV-LOCK-002` unchanged; nothing to register under `INV-LOCK-003`). The option taken on #5343 (the issue's own recommendation, recorded in the lane's claim comment of 5 Dec 2026; not an owner decision) is to cap the note at enqueue and at send with one helper, and not to serialise `noteLateCaptureRefunds`. The only change is a read: a card refund's own refund-note size now comes from `readCardRefundNoteRoom` (`src/lib/late-capture-note-room.ts`), where it used to come from `readCardRefundNoteShare`. The enqueue (`enqueueXeroRefundCreditNoteOperation`) stays lock-free, as before, on whatever client the caller passes.
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. At send, `createXeroCreditNote` still runs `assertNoRefundCreditNoteInFlight` before the new read, so the room is read with no other refund note for the payment in flight. The read runs again on every send attempt, so a note queued before the cap, or by a racing note call, is resized to what the receipt leaves at the moment it is sent.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The outbox row is still claimed by `claimXeroSyncOperationToRunning`, and a lost claim runs nothing. The cap only lowers the amount a won claim sends; it never sends where no note was sent before. Racing rows of $50 and $20 on a $50 receipt send $30 and $20, and replaying the refund webhook queues nothing more (`late-capture-card-refund-note-cap.realdb.test.ts`).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on these files: #5701, #5713, #5641, #5609, #5547, #5544, #5599, #5555; none changes the card-refund note branch this edits. PR #5304 (#4383) added the ask-time cap that this extends. Counterpart tests: `late-capture-refund-execution-cap.test.ts`, `late-capture-note-room.test.ts`, `card-refund-own-note.test.ts`, `late-capture-card-refund-note-cap.realdb.test.ts` (registered in `concurrency-lock-races.realdb.test.ts` and `scripts/ci/kept-change-realdb.sh`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

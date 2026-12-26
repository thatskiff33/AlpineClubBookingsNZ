<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1141`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock, key or transaction is added, moved or reordered (`INV-LOCK-002`, `INV-LOCK-003`; `advisory-lock-guard.test.ts` passes untouched). The lapse reader (`findNeverToldWaitlistOffers`) still runs inside `expireStaleOffers`'s transaction, which takes the Tier 2 global `pg_advisory_xact_lock(1)` and then each offer's own lodge key through `acquireLodgeCapacityLock`, in sorted order (`INV-LOCK-001`). The officers' alert and the member's own notice (after its send, in the sweep and past its cut-off) read the offer email's row outside any transaction, as before; while that row was never handed over, all of them now wait, so the sweep opens no window restart for it. One existing write sets one more column: a bounce report that names the row's own message now also clears `handoverState`.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The global key is the constant 1; each lodge key comes from the offer's immutable `lodgeId`. The offer email's row is read at its known id under those locks, as before, from the same columns.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The retry job's writes before its claim stay guarded on the row as it was read, and still do not touch `handoverState`, which is what keeps the "may have arrived" mark; a real PostgreSQL test drives both cases (`waitlist-owed-notices.realdb.test.ts`). The bounce write stays guarded on `BOUNCE_MARKABLE_STATUSES`, so a repeated report writes nothing. The guarded claim of the lapsing offer still decides whether anything is recorded or sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed source files: #6083, #6075, #6070, #6062, #6042, #6039, #6036, #6024, #6028, #6009. #6083 (ALP-1124) made the Waitlist page and the lapse read an unconfirmed offer email as told but unsure, and #6075 (ALP-1121) kept the mark through a failed retry; this change extends both. #6028 and #6009 changed only how the Waitlist and Email Deliverability screens read a refused request. Counterpart writers of `handoverState` are the row's creation, the email handover, the retry claim, a failed replay and the stranded-email sweep; none changes. An officer's Try again changes only the attempt count and time, and leaves the mark. No schema change, so old and new code both run during a deploy; until the old version stops, it reads and words these cases the old way.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

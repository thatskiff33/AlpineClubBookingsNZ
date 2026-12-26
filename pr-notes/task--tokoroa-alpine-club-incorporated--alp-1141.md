<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1141`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock, key or transaction is added, moved or reordered (`INV-LOCK-002`, `INV-LOCK-003`; `advisory-lock-guard.test.ts` passes untouched). The lapse reader (`findNeverToldWaitlistOffers`) still runs inside the Tier 2 `pg_advisory_xact_lock(1)` transaction of `expireStaleOffers` (`INV-LOCK-001`). The officers' alert and the past-cut-off notice read the offer email's row outside any transaction, as before. One existing write sets one more column: a bounce report that names the row's own message now also clears `handoverState`.
- Immutable pre-lock key source and mutable under-lock re-read: The lock key is the constant 1. The offer email's row is read at its known id under that lock, as before, from the same columns.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The retry job's writes before its claim stay guarded on the row as it was read, and still do not touch `handoverState`, which is what keeps the "may have arrived" mark; a real PostgreSQL test drives both cases (`waitlist-owed-notices.realdb.test.ts`). The bounce write stays guarded on `BOUNCE_MARKABLE_STATUSES`, so a repeated report writes nothing. The guarded claim of the lapsing offer still decides whether anything is recorded or sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed source files: #6083, #6075, #6070, #6062, #6042, #6039, #6036, #6024, #5927, #5720. #6083 (ALP-1124) made the Waitlist page and the lapse read an unconfirmed offer email as told but unsure, and #6075 (ALP-1121) kept the mark through a failed retry; this change extends both. Counterpart writers of `handoverState` are the email handover, the retry claim, the stranded-email sweep and an officer's Try again; none changes. No schema change, so old and new code both run during a deploy; until the old version stops, it reads and words these cases the old way.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

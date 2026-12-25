<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1124`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changes. The lapse reader (`findNeverToldWaitlistOffers`) runs inside the existing Tier 2 `pg_advisory_xact_lock(1)` transaction of `expireStaleOffers` (`INV-LOCK-001`) and now reads one more column. No lock site, key or order is added or moved (`INV-LOCK-002`, `INV-LOCK-003`; `advisory-lock-guard.test.ts` passes untouched).
- Immutable pre-lock key source and mutable under-lock re-read: The lock key is the constant 1. The offer email's row is read at its known id under that lock, as before, with `status`, `attempts`, `lastAttemptAt` and now `handoverState` from the same read, and no email bodies.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The guarded claim of the lapsing offer still decides whether anything is recorded or sent; this change only alters which of the two existing notices the claimed lapse records.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed source files: #6049, #6075, #6036, #6033, #6028, #5927, #5863, #5859, #5836, #5546. #6075 (ALP-1121) made an unconfirmed email read as told; #5927 is the last to touch the lapse reader. Counterpart writers of `handoverState` are the email handover, the retry claim, the stranded-email sweep and an officer's Try again; none changes. No schema change, so old and new code both run during a deploy; until the old version stops, an offer it lapses is still read the old way.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1028`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The diff touches two concurrency-sensitive files, `src/lib/cancelled-booking-late-capture.ts` and `src/lib/deleted-booking-modification-payment.ts`, and in both it changes comment text only (an `INV-ADDPAY` id inside a comment). No transaction, lock, lock helper, write, raw SQL or import changed; the late-capture record writer still takes global `pg_advisory_xact_lock(1)` alone. Tier (`INV-LOCK-001`), order and single mint of the per-lodge key (`INV-LOCK-002`) and lock-site registration (`INV-LOCK-003`) are all unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The lock key is the constant `1`, and no read before or after the lock was added, moved or removed.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim, `updateMany` guard or side effect moved; comparing each of the 11 touched `src/` files with `origin/main` after stripping comments gives identical code.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open PRs: #5932, #5929 and #5927 touch neither file (checked against each PR's file list); #5930 is this PR. Last ten merged PRs per file (`git log -10 --merges --first-parent origin/main -- <file>`; without `--first-parent` git's history simplification lists none): `cancelled-booking-late-capture.ts` #4171, #3715, #3593, #2971, #2783 (only five exist); `deleted-booking-modification-payment.ts` #5175, #4852, #4171, #3740, #3715, #3175, #2971, #2783, #2776, #2762. A comment-only change cannot conflict with any of their locks, transactions or state transitions.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

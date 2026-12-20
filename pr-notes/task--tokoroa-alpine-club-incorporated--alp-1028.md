<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1028`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The diff touches four concurrency-sensitive files, `src/lib/cancelled-booking-late-capture.ts`, `src/lib/deleted-booking-modification-payment.ts`, `src/lib/late-capture-unrecorded-refunds.ts` and `src/app/api/bookings/[id]/refund-request/route.ts`, and in each it changes comment text only (an `INV-ADDPAY` id inside a comment). No transaction, lock, lock helper, write, raw SQL or import changed; the late-capture record writer still takes global `pg_advisory_xact_lock(1)` alone. Tier (`INV-LOCK-001`), order and single mint of the per-lodge key (`INV-LOCK-002`) and lock-site registration (`INV-LOCK-003`) are all unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The lock key is the constant `1`, and no read before or after the lock was added, moved or removed.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim, `updateMany` guard or side effect moved; comparing each of the 20 touched `src/` files with `main` after stripping comments gives identical code.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open PRs as at 21 Dec 2026: #5933, #5934, #5935 and #5936; none touches the four files above. #5935 edits `docs/STATE_MACHINES.md` and `docs/CONCURRENCY_AND_LOCKING.md`, which this PR also edits (citation ids only), so whichever merges second may need a text merge there; no lock, transaction or state transition is in question. #5932 and #5929 have merged; #5930 is this PR. Last ten merged PRs per file (`git log -10 --merges --first-parent origin/main -- <file>`): `cancelled-booking-late-capture.ts` #4171, #3715, #3593, #2971, #2783 (only five exist); `deleted-booking-modification-payment.ts` #5175, #4852, #4171, #3740, #3715, #3175, #2971, #2783, #2776, #2762; `late-capture-unrecorded-refunds.ts` #4171 (only one exists); `refund-request/route.ts` #5829, #5794, #5453, #5461, #5427, #5020, #4138, #4073, #3921, #3593. A comment-only change cannot conflict with any of their locks, transactions or state transitions.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

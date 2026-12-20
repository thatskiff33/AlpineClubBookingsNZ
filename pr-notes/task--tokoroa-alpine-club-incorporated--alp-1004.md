<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1004`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: global cohort `pg_advisory_xact_lock(1)` (`INV-LOCK-001` Tier 2), composed per `INV-LOCK-002`. The reopen of a dismissed edit hand-back (`reopenInTransaction#1`): lock(1), booking row, task re-read, Payment row (`lockPaymentForRefundedTotal`, re-taken inside `reopenCashCeiling` where the journal branch already holds it), then the cap read. The by-hand edit review (`resolveManualRefundTask#1`): lock(1), booking row, owner credit key, Payment row (new, before `owed()` and the pre-claim cap, as `planEditReviewCardRefund` already orders it), then the claim; the allocation re-takes the row it holds. No new key or registry site (`INV-LOCK-003`: both sites' registry reasons updated in `advisory-lock-guard.test.ts`).
- Immutable pre-lock key source and mutable under-lock re-read: the payment id comes from the task row read under lock(1); the payment's cash columns and its card refund recovery rows are read afresh under the Payment row (`editHandBackCashCeiling`), no longer from the task read's snapshot.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged status-guarded `updateMany` claims (DISMISSED -> OPEN; OPEN -> COMPLETED). Both refusals throw before the claim; the realdb cases assert no reopen audit row, no restored debt, the task unchanged, and for the review the task still OPEN with no allocation.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last merged PRs on these files #5918, #5906, #5887, #5886, #5855, #5837, #5834, #5831, #5829, #5810, #5801, #5793, #5788, #5738, #5728, #5650, #5571 (the plan's list re-checked with `git log`). Open PRs #5927, #5930, #5934, #5936 and #5937 do not touch these hunks (#5930 edits `docs/CONCURRENCY_AND_LOCKING.md` and `docs/STATE_MACHINES.md` away from them); ALP-1024's branch has no commits yet and is reconciled when it opens a PR; #5933 merged with a comment-only change. Follow-ups filed (Sekreton, not left for the owner): ALP-1034, the reopen of a dismissed bank-refund void follow-up; ALP-1035, the edit's own sizing in `refundableCashForModification`. Counterparts: the appeal approval and recovery runner (card refund rows, ALP-921), the failed-later card refund debt (Payment row alone, #4104), refunded-total writers. Proven on PostgreSQL by `appeal-card-refund-in-flight-cap.realdb.test.ts` (held, refused, control, the review waiting on a writer's Payment row, and the reopen of an edit hand-back dismissed as raised in error waiting on the same writer), with `cancel-hand-back-reopen-cap`, `stripe-dispute-late-win`, `hand-back-dismiss-reasons`, `superseded-refund-other-doors-hold-back`, `door-card-refund-attribution-more` and `member-money-hand-backs` realdb suites green.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

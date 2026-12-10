<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-619`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no new writer, lock, transaction or guarded transition. The one production change is to `classOf` and `skipReasonForRow` in `src/lib/member-money/internal/credit-posting.ts`, which only the read-only unjournaled-credit census (`listUnjournaledCreditRows`) calls; `scripts/booking-ledger-census.ts` runs it inside `withReadOnlySnapshot`. The credit doors, including `postMemberCreditRestore`, and their member credit-ledger lock (`lockMemberCreditLedger`) are unchanged. `INV-LOCK-001` (tier), `INV-LOCK-002` (order, the per-lodge key) and `INV-LOCK-003` (registered sites) are untouched; no advisory-lock key is added or copied.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The census reads committed `MemberCredit` rows, now with their `description`, and takes no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: not applicable. The census writes nothing; a changed class or reason is only a reported finding.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the credit doors and census are PR #5766 (M5a) and PR #5788 (M5b); the one restore test `isCancellationCreditRestoreRow` is from PR #3811, and other recent PRs on these modules are #5465, #5460, #3871, #3715 and #3609. None changes a lock the census reads under. `member-money-credit-restore.realdb.test.ts` (in `scripts/ci/kept-change-realdb.sh`) and `member-money-credit-doors.test.ts` cover the change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

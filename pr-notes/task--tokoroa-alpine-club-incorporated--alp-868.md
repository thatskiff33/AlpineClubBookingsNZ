<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-868`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Built to the lane decision of 5 Dec 2026 recorded on #5727 (no owner comment overrides it). Engineering choices made inside the plan: the sweep-after-a-skipped-send test lives in `confirm-pending-owed-notices.test.ts`, where the sweep harness is; `docs/guides/notification-rules.md` is unchanged because it does not describe these two notices (only the "Booking email not sent" alert, whose rules did not change).

- None — built to the plan in #5727.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock key, acquisition order or transaction changes. The scheduled run's claim, charge, claim release (global `lock(1)` then the lodge key, `INV-LOCK-001`/`INV-LOCK-002`) and the card clear with its two owed-notice markers in one transaction (no advisory lock, as before) are untouched; `INV-PAY-158` (durable saved-card claim and its recovery) is unchanged. The only change is after the clear commits, on the base client: the owner's email is not sent when the release's own outcome (`SavedCardReleaseOutcome`, already in memory) says the booking is no longer PENDING or CONFIRMED. No database read was added.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The status the decision uses is the one the release already re-read under its locks (`statusFound`); nothing new is read.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The skipped owner's notice still goes through `deliverOwedNotice`, which claims the marker on the stamp the clear's transaction wrote (`claimByStamp`); a lost claim sends and clears nothing. A won claim now answers `settled` without a send, so the marker is cleared and no later sweep sends or retries it (tests in `saved-card-charge-failure.test.ts` and `confirm-pending-owed-notices.test.ts`, including a sweep eight days later that finds nothing).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5725 (#5704, the alert worded from the release outcome) and PR #5698 (#5346, `SavedCardReleaseOutcome` from the claim release) are the last merged on this path; this builds on both and changes neither's writer. Counterpart tests run: `cron-confirm-pending.test.ts`, `saved-card-charge-failure.test.ts`, `confirm-pending-owed-notices.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

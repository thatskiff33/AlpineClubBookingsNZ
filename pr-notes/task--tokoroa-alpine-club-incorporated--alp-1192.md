<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1192`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer. The change only reads: the member's appeal list and AI app answer (`readMemberRefundAppeals`), and the booking page inside the read-only snapshot it already opens. No tier (`INV-LOCK-001`), key, order (`INV-LOCK-002`) or lock site (`INV-LOCK-003`) is added or changed.
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. Each figure is worked out from the refund task and card refund rows on every load, so paying, closing or reopening a task shows by itself.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim and no side effect. `hand-back-dismiss-reasons.realdb.test.ts` reads the member's figures after a real decline, reopen and payment on PostgreSQL, and compares them with the officers'.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6109 (ALP-1165, whose declined reading this replaces), #6049, #6056, #6026, #5938, #5916, #5908, #5887, #5885 and #5858. The writers of what is read (approve, Mark paid, Dismiss, reopen, the card refund retry) are unchanged. No schema change. The appeal list's answer keeps `declinedAmountCents` and adds five figures; a page loaded before the release ignores them, and a new page given an older server's answer shows no "Refunded" figure. Open: #6123 (ALP-1194) uses the same reading for the personal data export and lands first; the only conflict is a comment at the top of `refund-appeal-outcome.ts`, where both sentences are kept.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

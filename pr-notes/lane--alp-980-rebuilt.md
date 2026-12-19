<!-- #5269: this pull request's notes file, named from the likely GitHub head
     ref `lane/alp-980-rebuilt`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer and no lock changes. `markBookingPaymentSucceeded` (`src/lib/payment-reconciliation.ts`) only adds `settledByPaymentIntentId` to the objects it already returns on the two duplicate-capture refund outcomes, from `settledPaymentIntentId`, which it already held for the refund alert. Nothing else changes: no lock, write, provider call, condition or statement order. The confirm-pending-guests route adds reads only: one `paymentTransaction.findUnique` by unique intent id through `officerChoiceHeld`, on the root client, outside any transaction, after the claim release or the failed settle has returned. A read that throws is logged and leaves the field out (`choiceHeldOrOmitted`). It never changes the answer's status, error or audit row.
- Immutable pre-lock key source and mutable under-lock re-read: None taken. The read is a report-only lookup by unique intent id with no lock (the same reading `officerChoiceHeld` already makes on the success answer, PR #5649).
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition, claim or side effect added. The read runs only after the route's existing claim release or settle has finished, and it only shapes the response body.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5649 (#5470) added `officerChoiceHeld` and the `paidConfirmationWithheld` writers, which are reused here unchanged. Its realdb pins (`confirm-pending-guests-notify-choice.realdb.test.ts`: `processingWebhook`, `laterNotifyClears`, `memberAuthenticates`, `memberPayDoor`) prove the rows the new sentences describe. PRs #5858, #5788, #5698, #5545, #5574, #5549, #5505, #5471 and #5385, the last merged into these files, are already on this branch's base, and this PR builds on them unchanged. Open PR #5897 (Sekreton ALP-1006) and merged PR #5887 (already on this branch's base) touch neither `payment-reconciliation.ts` nor this route, so there is no conflicting hunk. ALP-1012 (moves the duplicate-capture refund door) is backlog, not started; this PR only adds one returned field, which it can carry over by passing it through. `issue-1992-duplicate-capture-refund.test.ts` pins the field on both refund outcomes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

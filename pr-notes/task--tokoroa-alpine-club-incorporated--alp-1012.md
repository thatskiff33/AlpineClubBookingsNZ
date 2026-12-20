<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1012`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No participant, key or order changed. The four doors' happy-path closes stay one guarded single-row `updateMany` each, outside any advisory lock, as before (`INV-LOCK-001`..`003` unchanged); the capacity race's close stays inside its REFUNDED-event transaction (`closeRefundRowRecordingEvent`). The only new write content is `allocationPlan` with `madeRefundId` marks inside the same compare-and-set, and the recovery runner's existing plan-fenced mark (`markResentSlices`) now also runs on these four doors' rows.
- Immutable pre-lock key source and mutable under-lock re-read: Each row's key is built by the door's own builder in `payment-recovery-keys.ts` (byte-identical, pinned per door in `pre-persisted-refund-settle.test.ts`); the close re-checks the row's plan and status in its own `WHERE` (`sentPlanRowWhere`, or `untouchedPrePersistedRowWhere` for the late capture).
- Status-guarded claim and proof that a lost claim runs no side effect: The close is the claim; each epilogue (duplicate-capture event, capacity-race REFUNDED event, late-capture record and Xero step, edit-review REFUNDED event) runs only when that close moved the row (`closed === true`) or the runner's `completePaymentRecoveryOperation` returned true. Proven both orders per door on PostgreSQL in `door-card-refund-attribution-more.realdb.test.ts` (epilogue written exactly once; the runner's lost mark and close log at debug).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on these files: #5906 (ALP-1006, the shared settle this extends), #5905, #5887 (ALP-921, marking close), #5858, #5799, #5793, #5788, #5545, #5574, #5549. Counterparts: the recovery runner (`refundPlanOrRetryRefusals`, `completePaymentRecoveryOperation` with `lossExpected` / `settledDoorCloseWon`, unchanged), the refusal re-plan (`keepRefusedPrePersistedRefundOwed`, unchanged), the census `pre-persisted-door-close-census.test.ts`. Open: Sekreton ALP-971 edits the same reader's comment in `open-card-refund-owed.ts`; whichever lands second reconciles it. Deploy window: an older runner closes these rows unmarked; an older door's close on a plan a newer runner marked loses its compare-and-set and is read back.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

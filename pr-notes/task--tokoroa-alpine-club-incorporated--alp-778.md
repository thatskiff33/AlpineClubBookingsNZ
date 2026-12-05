<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-778`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

Built to the approved plan for #5355 and the owner decisions on #4516
(https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6863722255,
https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6864592386,
https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6888293958).
No owner decision changed. Engineering choices made inside the plan:

- "Already paid another way" is Mark paid back's completion, unchanged, so it queues the same Xero document Mark paid queues for that task (a cancellation's own hand-back and a card-shortfall bank part: one refund credit note, settled to `bankTransferRefundAccount` or left unsettled; an edit's: none; an appeal's part: its own note). It records a transfer already made; nothing moves through Stripe or Xero. Per the 14 Nov decision ("recorded as a payment, like Mark paid"): https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6863722255
- The new invariant is `INV-PAY-174`, the next free id (`INV-PAY-166` is the nightly money check). `INV-PAY-051` is not edited: it covers legacy edit financial reviews, which never reach the four-way Dismiss. Decision record: #5355
- "The club keeps it" is withheld from an approved appeal's bank part as well as from an edit's refund (Q3 extended by the approved plan: both were promised back on a live decision): https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4516#issuecomment-6864592386
- "Not now" is the fourth `dismissReason` value on the existing dismissal body (`not-now`), not a separate `set-aside` action: one dialog, one request shape, and the door (`setAsideManualRefundTask`) still writes only the set-aside columns behind the OPEN guard. Decision record: #5355
- To keep the queue and both refund-task routes within their size budgets, the withheld-share instruction moved unchanged into its own component (`manual-refund-task-withheld-share-instruction.tsx`) and the set-aside columns are one shared select (`OPEN_TASK_SET_ASIDE_SELECT`). Decision record: #5355
- The route refuses a cash-or-bank answer on any dismissal other than "already paid another way" (400), keeping #3536's refusal. Decision record: #5355

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: "Member declined" and "raised in error" are global-cohort settlement-money transitions (`INV-LOCK-001`): `pg_advisory_xact_lock(1)`, then the booking row, then the Payment row (`lockPaymentForRefundedTotal`, in `decideJournalHandBackDismissal`, now for every journal hand-back's dismissal), then the claim, then the journal post (`postHandBackCloseOut` or `withdrawDismissedHandBackDebt`). "Already paid another way" is the existing completion, order unchanged (`resolveManualRefundTask#1`). "Not now" (`setAsideManualRefundTask`) takes no advisory lock: it moves no money and writes only the set-aside columns. The reopen (`reopenInTransaction#1`) keeps #5197/#5480's order and also takes the Payment row for a `CLUB_KEEPS` task before its claim, then reverses the close-out (`reverseHandBackCloseOut`) before the debt restore. No new advisory key and no new order edge (`INV-LOCK-002`); sites registered in `advisory-lock-guard.test.ts` (`INV-LOCK-003`); `docs/CONCURRENCY_AND_LOCKING.md` gains the four-way Dismiss section in its writer index.
- Immutable pre-lock key source and mutable under-lock re-read: the task id and its booking id (written once at raise). Under the locks the task is re-read, the reason is checked again against `handBackDismissReasons` (a stale screen is refused), and the R05 chain tip, the close-out chain tip and the receipts are read under the Payment row.
- Status-guarded claim and proof that a lost claim runs no side effect: `updateMany where { id, status: OPEN }` writes DISMISSED plus `dismissalOutcome` (or, for "not now", only the set-aside columns); count 0 is a 409 and nothing posts, no journal batch, no audit row. The close-out and withdrawal post only after a won claim, keyed on chain tips so a replay posts nothing. Proven in `hand-back-dismiss-reasons.realdb.test.ts` (keep vs Mark paid, error vs Mark paid, not now vs Mark paid, two officers with different reasons: one winner, the loser writes no batch and no audit row).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: reconciled against #5728/#5480 (reopen's debt restore, reused as is), #5650/#5290 (intentless card receipts, collected by `receiptOfTransaction`), #5647/#5466, #5312 (kept-capture claim, untouched) and #5722 (migration order only: `20270110010000` sorts after its `20270109020000`). Counterpart tests: `advisory-lock-guard.test.ts`, `member-money-hand-backs.realdb.test.ts`, `ib-group-child-hand-back.realdb.test.ts`, `xero-bt-per-refund-notes.realdb.test.ts`, `concurrency-lock-races.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. "Already paid another way" only writes the Xero outbox row Mark paid already writes; the kick runs after the commit.

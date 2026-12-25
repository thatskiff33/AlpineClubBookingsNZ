<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1091`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One existing writer decides more; none is new. The failed-later writer (`keepFailedLaterCardRefundsOwed`, `src/lib/card-refund-failed-later.ts`) runs last inside `recordStripeRefundsAgainstTransaction`, under the Payment row that recorder already takes (`lockPaymentForRefundedTotal`). It is not in the global cohort (`INV-LOCK-001`): it moves no booking status or capacity and takes no advisory key.
  The order is unchanged (`INV-LOCK-002`): Payment row, refund rows, transaction row, `PaymentRecoveryOperation` rows, then the voided-note link rows of #6047 last. No lock site is added, moved or removed, so the inventory (`INV-LOCK-003`) is unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the charge's stored row and never changes. Everything the new rule decides on is read after the Payment row is held, on the writer's own client: the payment's card refund rows, refunds, live answers and close records (read there before this change too), and, new here, the booking's status and `CANCELLED` events, its edits, hand-back tasks and credits (`moneySizedSince`). They are plain reads.
  A writer that sizes a refund by what the payment has given back takes the Payment row before it reads that, so it either committed first and is seen, or it waits and then reads the refund as failed.
- Status-guarded claim and proof that a lost claim runs no side effect: The new outcome raises a row through the insert that was there: keyed on the Stripe refund, `skipDuplicates`, born with its attempts spent, so the runner never claims it. An open row's slice is still moved only by compare-and-set on its plan, status, attempts and next retry; a lost one throws and rolls the whole recording back. Where the open row's failure is held on a row of its own instead, the open row is not written at all. The officers' alert is sent after the commit, once per decision, as before.
  Two deliveries about one debt queue on the Payment row, and the second reads the row the first raised. One delivery that reports both refunds failed decides them in one transaction, each knowing the other failed. Both orders are run on real PostgreSQL in `card-refund-earlier-key.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on these files: #6049, #6053, #6047, #6045, #6027, #6006, #5986, #5982, #5981, #5953. Open pull requests could not be listed from the sandbox (no GitHub login), so the lane re-checks them before merge.
  #6049 added the marks and `whereMovedDebtIs`; that answers first and is unchanged, and the new reading is asked only where it says the debt has not moved. #6045 made the runner hold on the app's own refund (`INV-PAY-147`) and made Nothing left owed write a mark; both holds are kept, and the mark is read here. #6047 settles voided-note answers after this decision, still last. #6053 changes a recount this does not read. #6027 posts the journal from the refund rows and answers; a row raised held is posted as any dead failed-later row is.
  #6006 measures restored credit and touches no recovery row. #5986, #5982, #5981 and #5953 hold back or read card cash still owed, and read a held row as they read any dead card refund.
  Counterpart writers: "Paid another way", Nothing left owed, an Undo, a cancellation, an edit and an approved request all queue on the Payment row; the runner claims a row by status, and a row it holds is refused here as before.
  Old and new releases side by side: no new column, plan field or key is stored. The held row is an ordinary dead failed-later row, which the older release lists, never claims and closes the same way; only its text is new. After a rollback the older release raises and sends again as it did before this change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

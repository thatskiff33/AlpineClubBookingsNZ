<!-- #5535: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-966`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Card refund cash and dashboard-answer writers (`INV-LOCK-001`, `INV-PAY-176`). The automatic answer takes the booking's Payment row only; an officer's answer and Undo take `pg_advisory_xact_lock(1)`, then the Payment row, as before (`INV-LOCK-002`). The journal step they now run (`followDashboardAnswersInJournal`) locks that same Payment row again and nothing else, for "pays none" too: no new key, tier or order. The two `lock(1)` sites keep their registrations, with reasons updated (`INV-LOCK-003`, `advisory-lock-guard.test.ts`).
- Immutable pre-lock key source and mutable under-lock re-read: The key is the answer's or operation's `paymentId`. Under the Payment row the journal step re-reads the live answers, the refund rows, the row's plan marks, the answer chain and the open reservations. The posting context (configuration, not booking state) is resolved before the transaction opens (`INV-LOCK-004`).
- Status-guarded claim and proof that a lost claim runs no side effect: The plan's compare-and-set (`writeAnsweredPlan`; Undo's `updateMany` on status, attempts and plan) runs first and a lost one throws or adopts nothing, so the journal step is not reached. Journal posts are idempotent by event key; Undo's reversal is once per journal by the reversal key. The savepoint takes back a refused cap's partial posts; any other fault rolls back the answer too.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `open-card-refund-owed.ts`, `card-refund-dashboard-answer*.ts` and the journal's refund files: #5981, #5975, #5939, #5918, #5906, #5887, #5793, #5738, #5715, #5653. Counterparts reconciled: the recorder (`recordStripeRefundsAgainstTransaction`), the refund sender's reservation step, the failed-later writer, "Paid another way", the hold-back reader (#5975) and `--reconcile` all take the same Payment row first. Tests: `card-refund-dashboard-answer-journal.realdb.test.ts`, `card-refund-dashboard-answer.realdb.test.ts`, `member-money-refunds.test.ts`, `member-money-refunds.realdb.test.ts`. During a blue/green switch the old colour records an answer or an Undo without its journal step: until the next cash-writer run on that payment, or `--reconcile`, the journal still says what it said before, and an Undo missed that way is not listed by the census, so the after-deploy step runs `--reconcile` once whatever is listed. An old-colour failure of a refund answered, undone and answered again reverses the cash but leaves the second answer; the next run on the payment reverses it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

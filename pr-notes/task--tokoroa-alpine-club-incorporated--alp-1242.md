<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1242`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement-money writers already registered; no advisory key, tier, order or lock site is added (`INV-LOCK-001` to `INV-LOCK-003`). The runner's hold takes the Payment row alone, then writes: first an open question for each hand-made refund it is held on with no live record, then its own recovery row. An officer's answer, and its Undo, take `lock(1)`, then the Payment row, then the recovery rows and questions, as before.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant and the Payment row is found by the claimed row's `paymentId`. Under the lock `readDebtsTakenTogether` reads the refunds, card refund rows, answers, bank closes, latest cancellation and the marker migration's finish again, and the live answers are read again before a question is written. The club's money and date format are read before the transaction (`INV-LOCK-004`).
- Status-guarded claim and proof that a lost claim runs no side effect: The hold is the runner's existing guarded terminal failure on its own claim (status, attempt and processing start). A lost claim throws, so the questions roll back with it, and the email and audit entry follow only a commit. The answer's and the Undo's writes keep their compare-and-set on status, attempts, plan and words. Proven on PostgreSQL in `card-refund-debts-covered.realdb.test.ts`: two workers on two debts, two on one row, two officers at once, and an answer given while the row is being sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on these files: #6209, #6152, #6130, #6115, #6088, #6049, #6045, #6027, #5926, #5793. #6115 added this hold and its lock order, unchanged here. #6152 added the answer that settles a held row, its part send and the audit entry the Undo reads; this adds one field to that entry. #6088 and #6130 tell a held row that a refund has failed; their compare-and-set is unchanged. #6049's Undo raises a closed debt again; the refund it undid can now be named again. #6027 posts the answers to the journal, unchanged. #5793 added the one-live-answer index, the backstop for the new question. The open pull requests named at planning, #6223 and #6224, touch no card refund code; #6224 is merged and is in this branch.
  Compatibility: the migration is `SELECT 1`. The previous version reads the new words as a hold it knows, and may send without asking while both run (deploy note). An audit entry it writes has no new field, so an Undo of it stays on the cautious side.
  Counterpart tests: `advisory-lock-guard`, `advisory-lock-isolation-census`, `card-refund-part-repaid.realdb`, `card-refund-failed-later.realdb`, `card-refund-dashboard-answer.realdb`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

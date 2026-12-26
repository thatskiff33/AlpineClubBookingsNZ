<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1129`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new writer. The refund runner's preflight (`preflightCardRefundResend`, `src/lib/card-refund-resend-preflight.ts`) gains one short transaction that takes the Payment row alone (`lockPaymentForRefundedTotal`), reads, and writes nothing (`holdRowCoveredByRefundsOfOtherDebts`). It takes no advisory key (`INV-LOCK-001`), only the first lock of the order the preflight's own mark already uses, Payment row then recovery rows (`INV-LOCK-002`), and adds no Tier-2 site (`INV-LOCK-003`).
  The preflight also lists the payment's other captured charges, and records what Stripe says of them through the existing recorder and dashboard answer, each in its own transaction under the Payment row as before. Those two writers now run for more charges; neither changes.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id is on the claimed row and never changes. Everything the decision reads is read after the Payment row is held, on that transaction's client: the payment's refunds, card refund rows and live answers, the "Paid another way" closes, the rows an Undo or a part close raised, and the latest cancellation. The refund ids and metadata come from Stripe's list, read before; a refund counts only where the ledger, read under the lock, still counts it.
- Status-guarded claim and proof that a lost claim runs no side effect: A hold is the runner's existing terminal failure (`markPaymentRecoveryOperationFailed`), guarded on status, attempt and processing start, so a lost claim sends no email and writes no audit row. The runner's claim is read once more after this reading and before the send (`requireClaimStillHeld`), as before.
  Two rows of one payment, run in either order or at once, hold exactly one of them for one spare refund: each shares it out in the same fixed order. Forced on real PostgreSQL in `card-refund-debts-covered.realdb.test.ts`, with the recorder, a later failure, an Undo, "Paid another way" and a cancellation each waiting for the reading, and each committing between it and Stripe's reply.
  Stated limit: a refund that commits after this reading and before Stripe replies is not seen, including one by another worker already past its own reading. The next debt's reading sees it.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on these files: #6088, #6049, #6047, #6045, #6027, #5949, #5918, #5906, #5887 and #5799. Open PRs were not read: this sandbox has no GitHub access. `main` was merged at `ac51e81e89`.
  #6088 added the failed-later reading of a debt's standing; its walk is now shared with this one and answers the same (its suites are unchanged and pass). #6049's marks, answers and Undo, and #6045's holds, are read here and unchanged: those holds are checked first and keep their words. #6047 settles voided-note answers inside the recorder, still last. #6027 posts the journal from the refund rows; a held row is an ordinary dead refund there. #5949, #5918, #5906, #5887 and #5799 keep their Payment-row order, and none waits for anything while this reading holds that row.
  Counterpart writers: the recorder and the failed-later writer in it, both dashboard answers and Undo, "Paid another way", "Nothing left owed" and a cancellation hold the Payment row, so each has committed and is read, or waits. An edit's review or an approved request that raises a new debt takes the row too. The organiser-child and whole-group executors dispatch before the preflight.
  Old and new releases side by side: no column, plan field or key is new. A held row is an ordinary dead refund with new words, which the older release lists and closes the same way. An older worker still sends without this reading until it drains, as today.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

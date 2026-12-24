<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1081`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new writer, `answerVoidedCardRefundNote` (`src/lib/card-refund-void-answer.ts`), in the global cohort (`INV-LOCK-001`): `pg_advisory_xact_lock(1)`, then the Payment row (`lockPaymentForRefundedTotal`), then the payment's voided note links in id order, last and `FOR UPDATE NOWAIT` (`INV-LOCK-002`).
  It moves no money: it records an officer's answer about a voided card refund note, and queues or links the note that
  answer calls for. It is registered as `answerVoidedCardRefundNote#1` (`INV-LOCK-003`), and
  `advisory-lock-guard.test.ts` lists it. No new key, and no lodge or member key.
  Two existing writers also take those link rows now, under the locks they already hold, through
  `settleNoneNeededAfterFailure`: `keepFailedLaterCardRefundsOwed` (Payment row, no `lock(1)`) and
  `recordOrganiserChildRefundStatus` (`lock(1)`, then the Payment row). Both always use `NOWAIT`, so neither can wait
  on a writer that holds a link while it waits for the Payment row.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the voided note's link, which never moves to another payment; the refunds, their notes, the amount held and the marker are all read again under `lock(1)` and the Payment row.
  The answer is refused (409) when the note is already answered, holds nothing, or holds another amount than the
  officer was shown. While a failed card refund on the payment is still being put right and another note covers part
  of what is refunded, "none needed" is refused too, and so is either other answer when it would cap another
  unanswered note below what that note could hold.
- Status-guarded claim and proof that a lost claim runs no side effect: The marker on the voided link (`writeBankRefundVoidMarker`) is the once-only claim, written only over the state it was decided on and before the new note is queued, the hand-made note is linked or the audit row is written; all of them commit together or not at all.
  A second press or officer waits at `lock(1)`, finds the marker and gets a 409 with nothing queued. A busy link
  (55P03) rolls the answer back. An outbox row this transaction did not write itself (`xmin`), or one for another
  amount, rolls it back too. Proved on real PostgreSQL by `card-refund-void-answer.realdb.test.ts` (two officers, the
  same press twice, a refund or a failure committing while the answer waits for each lock, a busy link on both paths)
  and `organiser-child-refund.realdb.test.ts` (a joiner's refund that fails after "none needed").
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on the subsystem: #6033, #6027, #6025, #5981, #5939, #5918, #5906, #5834, #5831, #5822, #5799, #5793, #5781.
  #6033 added the hold this answers and the nightly spare marking (`markSpareCardRefundVoidsOnPayment#1`), which takes
  the same locks in the same order. Counterpart writers: refund recorders and "Paid another way" closes take `lock(1)`
  or the Payment row first; a webhook or the nightly check may queue a note without `lock(1)`, which the own-row check
  above covers. The void scan writes a link's metadata under its row lock and keeps the marker. Old and new releases
  side by side, and rolling back: an older release cannot read the new outcomes, and `docs/xero/ARCHITECTURE.md`,
  "Rolling back", says what it does with them and the steps to take first. Guide: `docs/CONCURRENCY_AND_LOCKING.md`,
  "An officer's answer about a voided card refund note (#6010)".
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. A hand-made note is read from Xero before the transaction and once more after it.

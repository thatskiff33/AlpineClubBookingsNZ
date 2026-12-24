<!-- #5535: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1085`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Card refund cash, the preflight's slice mark (`INV-LOCK-001`, `INV-PAY-147`). No advisory lock is taken or added, and no lock order changes (`INV-LOCK-002`). `findEarlierKeyRefunds` adds two plain reads outside every transaction, the charge's `PaymentRefund` rows and the payment's card refund `PaymentRecoveryOperation` rows. It writes nothing: what it finds joins the mark the preflight already wrote. The site is described in `docs/CONCURRENCY_AND_LOCKING.md` under slice evidence (`INV-LOCK-003`); no registered lock participant, key or guarded transition changed, so the lock inventory tests stand as they are.
- Immutable pre-lock key source and mutable under-lock re-read: No lock, so no key source. The reads come after the provider read and the canonical ledger write, so they see what that write recorded. "Marked on no other row" is read unlocked. A slice key names one slice of one row, so a refund under it pays that one debt whichever row marks it. Which rows sent the debt before is proved by the failed refund's own mark or slice key, or by its having been made outside the app, not by the recorded maker, which can be a guess; a match under an unproved chain holds the row.
- Status-guarded claim and proof that a lost claim runs no side effect: The mark is the existing `updateMany` compare-and-set on the stored plan as read, `PROCESSING` and the runner's `processingStartedAt`. A lost one throws before any slice is sent. A failed read of the app's own records throws there too, and a hold throws after the marks it could make are stored and before anything is sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the preflight, the recovery runner, the failed-later writer and the dashboard answer: #6027, #5981, #5949, #5939, #5918, #5906, #5887, #5799, #5793, #5627. Counterparts reconciled: the runner's claim, the failed-later writer (`keepFailedLaterCardRefundOwed`), the dashboard answer and its Undo, and the sender's reservation (`reserveCardRefundSlice`), none of whose locks or guards change. The four steps run on real PostgreSQL through the real re-send path, in and out of the journal, with the debt's row open and closed, and the lost refund recorded before and after the re-send is raised (`card-refund-earlier-key.realdb.test.ts`). No stored value changes shape: an adopted refund is the same `madeRefundId` the deployed code already writes and reads. During a blue/green switch the old colour can still send a debt under its new key without looking for the earlier refund.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. No Stripe call is added; the refunds are the ones the preflight already lists.

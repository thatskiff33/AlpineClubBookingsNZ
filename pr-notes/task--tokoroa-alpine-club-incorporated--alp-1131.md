<!-- ALP-1131: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1131`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One settlement-money writer changes. The inbound Internet Banking settle (`syncInternetBankingPaymentsForPaidInvoice`) may now owe a later transfer back, or write a once-only notice for the officers, when the cancel itself had settled the earlier money (`oweLaterCashAfterCancel`). `INV-LOCK-001`: it stays a global-cohort transition. `INV-LOCK-002`: order unchanged, `lock(1)`, the lodge key, the owner's credit key for a member's booking, then the `Payment` row. No advisory key and no row lock is added; the new reads (invoice links, supplementary links, other payments' receipts, earlier notices) are plain. The refund debt still reads the owner plainly, so there is no `Payment` to booking edge. `INV-LOCK-003`: the site is re-registered in `docs/CONCURRENCY_AND_LOCKING.md`.
- Immutable pre-lock key source and mutable under-lock re-read: The settle still takes the lodge key from the booking's immutable lodge. The credits, tasks, receipts, links and notices it decides from are all read after its locks.
- Status-guarded claim and proof that a lost claim runs no side effect: The task is keyed on the payment and the invoice's cash total, and the notice on the same two, so the second of two deliveries finds the first's row under the locks and writes nothing. The notice's email is claimed after the commit by one conditional write on the marker as read; a lost claim sends nothing, and a failed send gives the claim back for a replay or the inbound cron. `late-cash-paid-before-cancel.realdb.test.ts` holds a row until each side is seen queued behind it: two deliveries at once, for the task and for the notice, and a delivery against the cancel in both orders.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `invoice-paid-effects.ts` and `later-cash-hand-back.ts`: #6091, #6079, #6065, #6053, #5855, #5788, #5609, #5532, #5460, #5175; #5231 and #4998 are next. On the marker module and its senders: #6031, #6026, #5532, #5448, #5417, #5168, #4539, #4437, #4094. #6079 (ALP-1117) wrote the task, key and receipt reused here, and its real-database suite passes unchanged. #6091 (ALP-1153) put the payment that holds a shared invoice first; two bookings on one invoice are never proved here, so that order changes no amount owed. #5532 wrote the claim that sends the floor alert, now shared by both. Counterpart writers read: the paid cancel, the hand-back closer, reopen and dismissal, the refund-appeal approval, member merge, and the kept settle's floor alert. Open pull requests could not be listed from the build machine. While a deploy runs both versions, an old server stays silent as today; the next delivery to a new server raises the task or the notice.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

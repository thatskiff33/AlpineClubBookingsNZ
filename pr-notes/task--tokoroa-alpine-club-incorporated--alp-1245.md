<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1245`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One writer, the inbound Xero settle (`syncInternetBankingPaymentsForPaidInvoice`), settlement money, global tier. Its order is unchanged: `lock(1)`, the lodge key, the owner's credit key for a member's booking, the `Payment` row (`INV-LOCK-001` to `INV-LOCK-003`). No key, order or row lock is added. Inside that transaction it now also reads what only a payment's Xero refund notes say was given back (`readNoteOnlyRefunds`), and may write one more notice marker (`BookingEvent`).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The refund-note links and create rows, completed tasks, card refunds and edit notes are all read after the locks, on the settle's own transaction.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A later transfer's task is still found by its occurrence key and the marker by what it says, both under `lock(1)`, so the second of two deliveries writes neither. The email goes after the commit on the marker's own conditional claim. `later-cash-note-only-refund.realdb.test.ts` forces two deliveries to overlap and counts one task, one marker and one email.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merges on these files: #6209, #6203, #6200, #6197, #6162, #6161, #6143, #6121, #6131, #6112. This branch holds all of them.
  #6143 (ALP-1218) counts what a refund request took from a lowered task: its sum is kept and the refund is added beside it. #6121 (ALP-1167) built the undo of a retirement: it holds `lock(1)` and then the Payment row, its answers do not change, and the two are raced in both orders in `xero-refund-note-undo-retirement.realdb.test.ts`. #6112 (ALP-1136) and #6100 (ALP-1131) built the closed-task and unproved notices, whose suites pass.
  Counterpart writers: an undo of a retirement, a hand-back's close, an answer recorded by hand and a paid cancel hold `lock(1)`; a void of the payment's refund note takes the `Payment` row. A note's completion takes neither, so a link it commits just after the read is seen by the next delivery.
  Open pull requests were not checked: the build environment has no GitHub access.
  Old and new code can run side by side, with a stated window: an old server reads the marker's third reason as the older notice, raises no task for that payment and tells the officers instead; if it sends the notice, the wording and amount are the older ones. `docs/CONCURRENCY_AND_LOCKING.md` says so.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

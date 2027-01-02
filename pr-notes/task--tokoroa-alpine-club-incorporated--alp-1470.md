<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1470`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. No writer, key, order or lock site is added (`INV-LOCK-001` tier, `INV-LOCK-002` order, `INV-LOCK-003` register). The change is two more reads (`readUnpaidInvoiceClearedCents`: `XeroObjectLink`, then `XeroSyncOperation`) on the client the money check already reads with. The nightly check reads them inside its one `REPEATABLE READ`, `READ ONLY` snapshot and takes no lock. The back-post and the member-money trial read them inside the transaction they already hold, after their existing locks.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable, as no lock is taken. In the back-post the new rows are read after global `pg_advisory_xact_lock(1)`, the lodge key, the member keys and the payment and booking rows, and read again for its final judgement.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim and no side effect: nothing is written. The PostgreSQL test compares the booking, payment, payment rows, Xero links and Xero operations before and after the check and the back-post's dry run, byte for byte.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged per file, read from `main`'s history. `booking-ledger-projection-census.ts`: #6246 #6103 #5820 #5366 #4659 #4636 #3920 #3901 #3913 #3871. `booking-ledger-projection-census-store.ts`: #6238 #6255 #6152 #6130 #6112 #6109 #6103 #6049 #5738 #5609. `booking-ledger-projection-census-row.ts`: #6238 #6130 #6112 #6109 #6103 #5738 #5609 #5366 #4901 #4890. `xero-clearing-allocations.ts` (the pure half moved to a leaf and re-exported, no rule changed): #6100 #5532 #4896 #4790 #4785 #4754 #3715. `invoice-clearing-note-evidence.ts`: #3715. #6272 (ALP-1441), which changes the same census files for group debts, is merged in here. Its group trial, and ALP-1420 and ALP-1421 when built, read this rule through the one census row and its evaluation, so none needs a copy. Counterpart writers, read and unchanged: the never-captured cancel (`booking-cancel.ts`), the unpaid hold's release, the repair tool's clearing note, the clearing note's builder and its inbound sync. No schema change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each condition taken out once, its tests seen red, then put back:
  - the rule (`onlyUnpaidInvoiceCleared`, `hasMoneyColumns`), red in `booking-ledger-projection-census.test.ts`: booking cancelled; not paid by a group organiser; payment left refunded by a note, never `SUCCEEDED`; not marked paid by an officer; amount equal to the cent; record proved at all; a captured row, a recorded refund and a credit row each still counted; and the rule itself switched off
  - the proof (`readUnpaidInvoiceClearedCents`), red in `invoice-clearing-note-evidence.test.ts`: one live note only; the booking's own clearing note; not voided; every row agrees; allocated in full; says the invoice was unpaid; not the unpaid rest of a part-paid booking; not scoped to a review task; the row is that note's
  - the reads, red in `cancelled-unpaid-clearing-note-census.realdb.test.ts`: live links only; the payment's own notes read; the proof handed to the rule
- Independent review of `55241612c3`, one lens (money correctness with `INV-SSOT`), code read only: no booking found where money moved and the check is now silent. Two findings. Fixed: a booking whose price was lowered before the cancel stayed listed, because its payment reads `PARTIALLY_REFUNDED`; it is now proved like the rest. Fixed: `docs/MAINTENANCE.md` claimed more than the rule does. Left listed on purpose, and tested: one whose price was raised first, where the refunded figure stops at the payment's first amount and so does not match the note to the cent.
- Second independent review, of `4fc1e99a0c` (all lenses, with the PostgreSQL test run and 12 conditions of the rule and the proof taken out again, each seen red): no fault in the rule. It corrected one date in a comment and one unused variable in a test.

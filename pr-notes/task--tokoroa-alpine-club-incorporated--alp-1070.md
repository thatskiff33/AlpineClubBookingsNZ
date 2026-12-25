<!-- ALP-1070: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1070`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock, key or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). `supplementaryBilledCents` only reads, inside the transaction and under the locks its two callers already hold: the bank-transfer settle and the voided-note excess check, both under the `Payment` row. The supplementary enqueue still takes the key of every edit it bills, sorted, then writes the same one row; that row's payload now also lists those edits.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The queued rows still to come are read before the invoice links, as before, so an invoice raised between the two reads is seen by one of them. The rows that raised the links are read after them, so every link read has the row that names it.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No status transition or claim is added.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged PRs on `src/lib/xero-inbound`, the supplementary enqueue and its payload are #6053, #6050, #6031, #5926, #5855, #5828, #5831, #5801, #5824 and #5788. #6031 introduced this helper's current shape and the alert; #6053's `uncounted-note-cancel.ts` does not read the figure; #4384 gave the enqueue the list of edits it locks, which is the list now stored. Old deployed code ignores the new payload key, and new code reads a row without it. Eleven older checks of the combined-invoice mark, in six files (`additional-capture-receipt-gate.ts`, `additional-capture-receipt-link.ts`, `additional-capture-recorder.ts`, `credit-release-xero-payment.ts`, `late-capture-kept-xero.ts` and `late-capture-recorded-elsewhere.ts`), now call `isPrimaryInvoiceGapPayload`: the same test on the same row, at the same point under the same lock. The last ten merged PRs on those files are #5769, #5760, #5637, #5534, #5493, #5460, #5301, #4998, #5136 and #5100; no lock, claim or order of theirs changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

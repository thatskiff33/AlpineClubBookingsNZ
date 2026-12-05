<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-831`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. This is PR 1 of 2 for #5473 (shared core, the
safeguard's role column, supplementary invoices, edit credit notes); combined
group settlement invoices are the second PR. Engineering choices inside the
plan, settled in review of PR #5746, follow as prose because none is a
material deviation.

Line GST. The slice documents do not share their GST in proportion. An edit's
lines can net added and removed nights, so each line takes its own GST at the
rate the journal's tax code records and only the residual moves, a cent at
most a line (`allocateTaxByLineSplit` beside `allocateTaxAcrossLines` in
`member-money/internal/tax.ts`, chosen per group by `taxLinesFromJournal`);
more is a `TAX_CENTS` conflict. The primary invoice keeps its #5208
allocation, its frozen fixture unchanged.

Earlier attempts. An earlier attempt explains a changed reply only when its
operation names the document Xero raised and it billed the same total; a
restate drops the old amount's stored lines. So a document first tried while
paused whose reply was lost now pauses when resent (safe), where the plan had
it recorded from the earlier lines.

Worked example. The note reads 11.73 where Xero would work out 11.75 (not
11.74 as first sketched: the note itemises per night), with the same identity
26.09 + 5.21 minus 11.73 = 19.57.

Void. No app path re-raises a voided supplementary invoice or edit note under
a fresh key, so the void case is proved as "a resend gets the voided document
back, untouched" and stated as a limit.

For the owner's demo-company pass, proved only on the Xero stand-in and not
asserted as fact: whether Xero keeps a `TaxAmount` sent on a credit note
line; whether it keeps one on a supplementary invoice line; what it does
with a line whose `TaxAmount` is a cent from its rate; and whether it keeps
an idempotency key for a request that created nothing.

- None — built to the plan in #5473 (journal GST behind the same safeguard; #5208's owner decision of 18 Nov 2026 covered the primary invoice only and is not cited for these kinds).

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new advisory-lock key, order or site (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The supplementary invoice and edit credit note senders gain reads only before the send: the GST-override pause and the earlier attempts' stored lines under the document's idempotency key, both read outside any transaction (`INV-LOCK-004`), before the request payload is stored and before the supplementary sender's anchor-lock waiver transaction, which is unchanged. After the Xero create, one `XeroTaxOverrideMismatch` insert (with its audit row) in its own short transaction, unique on `xeroSyncOperationId`. The restate of a queued supplementary invoice (`restatePendingSupplementaryInvoiceAmount`, inside the enqueue's existing advisory-locked transaction) now also drops the old amount's stored lines from the same status-guarded `updateMany`; its lock, guard and order are unchanged. No booking status, payment, capacity or credit write changes.
- Immutable pre-lock key source and mutable under-lock re-read: None taken: the mismatch row is keyed by the sync operation id; the manifests keep their own unique keys (role and legacy key, role/account/charge/slice coverage), unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: The mismatch insert is unique on `xeroSyncOperationId`, so a second record for the same operation is a no-op and writes no audit row. The edit note's manifest keeps PR #5715's `retryLostCoverageRace` and `refuseCoveredSlices` exactly; the re-plan and the confirmation against the sent and returned lines run outside its transaction. The pause clear keeps its status-guarded `updateMany ... WHERE clearedAt IS NULL`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5384 (#5208's primary invoice journal GST and the safeguard this extends; `xero-booking-invoice.test.ts` and the primary plan fixture unchanged and green); #5715 (merged into this branch; the note recorder is built on its retry, `xero-booking-invoice-manifest-round-trip.realdb.test.ts` green); #5713, #5726, #5697 (Xero sender and manifest neighbours, no lock change); #5722 (merged into this branch; its stand-in failure list kept beside this PR's, `xero-own-money-receipt.realdb.test.ts` green); #5734 (#5343's late-capture refund notes, merged into this branch: this PR stays out of `xero-credit-notes.ts` and that path, `late-capture-card-refund-note-cap.realdb.test.ts` green beside this PR's two files in `scripts/ci/kept-change-realdb.sh`). The migration only adds a nullable column (`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

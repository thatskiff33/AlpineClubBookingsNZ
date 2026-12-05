<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-831`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. This is PR 1 of 2 for #5473 (shared core, the
safeguard's role column, supplementary invoices, edit credit notes); combined
group settlement invoices are the second PR. Engineering choices inside the
plan: an edit's documents itemise per night, so the worked example's note
reads 11.73 where Xero would work out 11.75 (not 11.74 as first sketched),
with the same journal identity 26.09 + 5.21 - 11.73 = 19.57; the Xero stand-in
also loses a credit note create's reply after the write lands, to prove the
replay of a note; `xero-tax-override-document.ts` joins the member-money
census's reviewed list (a type import of the role enum); no app path re-raises
a voided supplementary invoice or edit note under a fresh key, so the void case
is proved as "a resend gets the voided document back, untouched" and stated as
a limit.

- None — built to the plan in #5473 (journal GST through the same allocator and safeguard; #5208's owner decision of 18 Nov 2026 covered the primary invoice only and is not cited for these kinds).

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new advisory-lock key, order or site (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The supplementary invoice and edit credit note senders gain reads only before the send: the GST-override pause and the earlier attempts' stored lines under the document's idempotency key, both read outside any transaction (`INV-LOCK-004`), before the request payload is stored and before the supplementary sender's anchor-lock waiver transaction, which is unchanged. After the Xero create, one `XeroTaxOverrideMismatch` insert (with its audit row) in its own short transaction, unique on `xeroSyncOperationId`. No booking status, payment, capacity or credit write changes.
- Immutable pre-lock key source and mutable under-lock re-read: None taken: the mismatch row is keyed by the sync operation id; the manifests keep their own unique keys (role and legacy key, role/account/charge/slice coverage), unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: The mismatch insert is unique on `xeroSyncOperationId`, so a second record for the same operation is a no-op and writes no audit row. The edit note's manifest keeps PR #5715's `retryLostCoverageRace` and `refuseCoveredSlices` exactly; the re-plan and the confirmation against the sent and returned lines run outside its transaction. The pause clear keeps its status-guarded `updateMany ... WHERE clearedAt IS NULL`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5384 (#5208's primary invoice journal GST and the safeguard this extends; `xero-booking-invoice.test.ts` and the primary plan fixture unchanged and green); #5715 (merged into this branch; the note recorder is built on its retry, `xero-booking-invoice-manifest-round-trip.realdb.test.ts` green); #5713, #5726, #5697 (Xero sender and manifest neighbours, no lock change). The migration only adds a nullable column (`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

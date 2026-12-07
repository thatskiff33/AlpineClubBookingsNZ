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
more is a `TAX_CENTS` conflict, and so is a residual that could only be
placed on a line with no GST of its own or by moving a line's GST across
zero. A group with no coverage and no journal tax takes the document's rate,
so a fee invoice whose edit swaps nights at one price is covered. These
documents freeze `taxAllocation.method: "JOURNAL_LINE_SPLIT"`. The primary
invoice keeps its #5208 allocation (`JOURNAL_LARGEST_REMAINDER`), its frozen
fixture unchanged.

Earlier attempts. Each earlier attempt under a document's key is read with
how it ended. On a supplementary invoice or an edit credit note, one that
billed the same total and sent other line tax counts, and the reply is not
compared, when the reply holds its lines and the tax it sent
(`earlierAttemptsExplainingReply`, the one test the safeguard and the
manifest share), unless its stored response proves Xero refused it and
created nothing (xero-node's rejection with a 4xx other than 408, or the
stored day-limit error; `responseProvesXeroRefusedCreate` in `xero-json.ts`,
which also reads the rejection where the outbox stored its text inside an
Error, as it does for a queued operation). So a lost reply, a 5xx, or an
attempt still in flight does not pause the club; a refused first attempt
whose resend Xero changes still does, and so does a reply holding neither
attempt's tax. The plan had every earlier attempt count; the proved-refusal
exception and the reply test are the additions. The primary invoice's rule and `xero-booking-invoice.test.ts` are
main's, unchanged: no change to it was needed. The restate of a queued
supplementary invoice is main's too and keeps the stored request.

Unknown outcome. When the only earlier attempt that explains a reply sent no
line tax and its outcome is unknown (sent 5.21, Xero holds 5.22), the
document may be that attempt's or this one's with its GST changed. Its
manifest is a `TAX_CENTS` conflict holding the lines sent and no coverage, as
`confirmBilledPrimaryInvoice` records a primary invoice's, never `COVERED`.
A mismatch row that does not pause was not used: an open row is what pauses,
on this release and on the draining one, so a non-pausing row would need a
new column and a change to both pause reads. The manifest and a warning in
the log are the record; no admin screen lists manifest conflicts yet, for
any document kind.

Worked example. The note reads 11.73 where each line's own GST at the rate
adds up to 11.75 (not 11.74 as first sketched: the note itemises per night),
with the same identity 26.09 + 5.21 minus 11.73 = 19.57.

Void. No app path re-raises a voided supplementary invoice or edit note under
a fresh key, so the void case is proved as "a resend gets the voided document
back, untouched" and stated as a limit.

For the owner's demo-company pass, proved only on the Xero stand-in and not
asserted as fact: whether Xero keeps a `TaxAmount` sent on a credit note
line; whether it keeps one on a supplementary invoice line; what it does
with a line whose `TaxAmount` is a cent from its rate; how Xero itself rounds
a line's GST (the stand-in rounds half up); whether it keeps an idempotency
key for a request that created nothing; and whether a validation refusal
echoes the document under an all-zero id (the refusal test ignores one).

A limit of the stored history, stated and not fixed here: an outbox row is
reused across attempts, so only its last attempt is read, and only the newest
20 operations under a key are read. Either can pause the overrides on a
document Xero did not change; finance checks it and resumes.
(A refusal that follows a try Xero left unanswered in the same call, such as
a 5xx then a 429, is marked by `withXeroRetry` and read as unknown, not
refused.)

- None — built to the plan in #5473 (journal GST behind the same safeguard; [PR #5384](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5384) (merged) built the journal GST and its safeguard for the primary invoice only).

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new advisory-lock key, order or site (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The supplementary invoice and edit credit note senders gain reads only before the send: the GST-override pause and the earlier attempts under the document's idempotency key (each one's stored request, stored response and Xero object id), both read outside any transaction (`INV-LOCK-004`), before the request payload is stored and before the supplementary sender's anchor-lock waiver transaction, which is unchanged. After the Xero create, one `XeroTaxOverrideMismatch` insert (with its audit row) in its own short transaction, unique on `xeroSyncOperationId`. The restate of a queued supplementary invoice (`xero-supplementary-invoice-enqueue.ts`) is unchanged from main. Two attempts under one key that overlap share the one active operation row, as before; the later one reads the earlier as an attempt of unknown outcome and records no mismatch (`xero-slice-document-journal-tax.realdb.test.ts`, case h). No booking status, payment, capacity or credit write changes.
- Immutable pre-lock key source and mutable under-lock re-read: None taken: the mismatch row is keyed by the sync operation id; the manifests keep their own unique keys (role and legacy key, role/account/charge/slice coverage), unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: The mismatch insert is unique on `xeroSyncOperationId`, so a second record for the same operation is a no-op and writes no audit row. The edit note's manifest keeps PR #5715's `retryLostCoverageRace` and `refuseCoveredSlices` exactly; the re-plan and the confirmation against the sent and returned lines run outside its transaction. The pause clear keeps its status-guarded `updateMany ... WHERE clearedAt IS NULL`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5384 (#5208's primary invoice journal GST and the safeguard this extends; `xero-booking-invoice.test.ts` and the primary plan fixture unchanged and green); #5715 (merged into this branch; the note recorder is built on its retry, `xero-booking-invoice-manifest-round-trip.realdb.test.ts` green); #5713, #5726, #5697 (Xero sender and manifest neighbours, no lock change); #5722 (merged into this branch; its stand-in failure list kept beside this PR's, `xero-own-money-receipt.realdb.test.ts` green); #5734 (#5343's late-capture refund notes, merged into this branch: this PR stays out of `xero-credit-notes.ts` and that path, `late-capture-card-refund-note-cap.realdb.test.ts` green beside this PR's two files in `scripts/ci/kept-change-realdb.sh`). The migration only adds a nullable column (`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-758`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation
None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One writer only, the download's audit row (`createAuditLog`, `booking.statement.downloaded`), written after the PDF is rendered, in no transaction and under no advisory lock, exactly as the existing invoice and credit-note downloads. No booking, payment, credit, capacity or Xero state is written.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock. The statement reads the booking page's own record (`loadBookingDetail`) once, then the amount owed and invoice-update state, all reads.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no claim. A failed audit write withholds the PDF (`AUDIT_FAILED`), so nothing is handed over without its row.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5201 (Xero invoice and credit-note downloads, the offer and summary this reads) and #5066 (the generated invoice whose PDF kit this shares) are the only merged PRs on these files; `booking-invoice-download.test.ts` keeps their behaviour and adds the statement's. No open PR touches the booking invoice download, its routes or `booking-invoice-pdf.ts` as far as the lane could check from the repository.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The statement makes no provider call at all.

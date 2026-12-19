<!-- #5269: this pull request's notes file, named from the likely GitHub head
     ref `task/tokoroa-alpine-club-incorporated/alp-1008`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer. `src/lib/admin-payments-service.ts` is a read of payments the filters already match: the Settlement sort and the Refunded / Credited tile now call `refundedCentsReturned` over rows the list already loaded, and take no lock. `src/lib/booking-payment-state.ts`, `src/lib/payment-status-display.ts`, `src/lib/payment-net-collected.ts` and `src/lib/connection-shapes/finance-payments.ts` are synchronous wording, figures and allow-lists, with no transaction, database write, raw SQL, lock, database client or re-export. Diagnostics add two fields from the boolean the evidence pack already computes.
- Immutable pre-lock key source and mutable under-lock re-read: None taken; the list, the tile and diagnostics read rows their callers already loaded outside any transaction.
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition, claim or side effect; the functions return wording and display figures.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5885 (ALP-1001) made `refundedCentsReturned` the one returned figure for the settlement chip, lines, filter and diagnostics kind. Counterpart writers of `refundedAmountCents` (the Xero linked-total writers, `booking-cancel.ts`) are unchanged. The Amount headline and Amount sort still read the stored net. Census `booking-payment-taken-census` passes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

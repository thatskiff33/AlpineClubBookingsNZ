## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Xero outbox completion and Retry, guarded by operation id, status and claim time. INV-LOCK-001, INV-LOCK-002 and INV-LOCK-003: no new advisory key, order or site. Named links still take the global key first. The existing credit allocation, shortfall and kept receipt writers retain their separate transactions.
- Immutable pre-lock key source and mutable under-lock re-read: The original operation id identifies the row. The claim checks its live status and officer marks. The linked invoice check reads the booking again and refuses a missing or different invoice. The payment repair reads the attempted cents stored at link and looks for a live payment link on that invoice.
- Status-guarded claim and proof that a lost claim runs no side effect: runWithClaimedOriginal claims only FAILED for a booking replay and only PARTIAL for a payment repair. A stale FAILED read lost against PARTIAL in xero-card-payment-recovery.realdb.test.ts without allocation or payment. INV-INT-029 prevents the outbox failure replacing PARTIAL. A failed repair gives back its own claim with the payment evidence intact.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open #6152, #6193, #6201 and #6202 do not touch these writers. Last ten merged across the three production files: #6155, #6138, #6096, #6072, #6077, #6025, #6008, #5834, #5783 and #5746. Also checked #6153. Named invoice adoption and its tasks still commit together. Extra invoice claims and officer marks, refund reversals, Stripe postings, tax, email and document order are unchanged. Group settlement has no card write. Extra invoices that record payment skip notices. Kept receipts already retry payment by link and now show both faults. Old rows use the original repair; an older worker understands the payment fault but not the new instruction to resume checks.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1010`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. `member-credit-booking-rows.ts` gains a pure rule (`keptAppliedCreditCents`) that `getNetCollectedPaymentParts` now calls in place of its own status test; `listAdminPayments` and the booking page's payment projection pass figures they already read into it. No new lock, advisory key, transaction or write (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: None: the changed code takes no lock and reads nothing new.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect; the change is a read-only display figure and two message tokens.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5902 (ALP-1009), #5896 (ALP-1008) and #5885 (ALP-1001) last changed these readers, all merged before this branch; none touched a writer. The existing Net Collected tests (`booking-payment-state.test.ts`, `finance-booking-metrics.test.ts`, `admin-reports.test.ts`, `card-refund-paid-another-way.test.ts`, `refunds-and-credits-owed.test.ts`) pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

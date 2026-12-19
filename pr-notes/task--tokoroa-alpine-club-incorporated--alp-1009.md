<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1009`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. `payment-status-display.ts` and `admin-operational-state.ts` gain pure functions; `listAdminPayments` and the diagnostics finance evidence pass a column they already read (`Payment.source`) into those pure functions. No new lock, advisory key, transaction or write (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: None: the changed code takes no lock and reads nothing new.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect; the change is the wording of a read-only display.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5896 (ALP-1008) and #5885 (ALP-1001) last changed these list and badge readers, both merged before this branch was cut from a3971e6b8e; neither touched a writer. `advisory-lock-guard.test.ts` and the fast censuses pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1018`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Only comments change in `admin-payments-service.ts` and `member-credit-booking-rows.ts`; the connection shape and catalogue text are types and strings. No new lock, advisory key, transaction or write (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: None: the changed code takes no lock and reads nothing new.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect; the change adds a read-only figure to an AI app's answer.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5908 (ALP-1010) added the figure and was the last change to these readers; it touched no writer. The existing payments-row and diagnostics tests pass unchanged apart from the two AI-app cases this PR turns into presence cases.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-871`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- For #5723, the [shared hook](../src/app/%28admin%29/admin/finance/xero/_components/use-auto-load-once-per-opening.ts) gained an optional `queryKey` so Inbound Events and Operations still reload when a filter or page changes. Existing callers pass no key and behave as before.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. Client-side admin panels only; they read three existing GET routes and write nothing.
- Immutable pre-lock key source and mutable under-lock re-read: N/A, no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A, no claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5706 (the shared hook) and PR #5722 (last change to `operations-panel.tsx`), both merged; their tests (`usage-panel-auto-load`, `health-diagnostics-auto-load`, `mappings-panel-auto-load`, `xero-panels-action-attention`) pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

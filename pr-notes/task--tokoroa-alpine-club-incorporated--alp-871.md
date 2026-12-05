<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-871`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Built to the plan in #5723. One engineering choice inside it: the shared hook gained an optional `queryKey` (what a filtered list is asking for), because the Inbound Events and Operations lists must still reload when a filter or page changes, which the old open-keyed effects did by accident of their dependencies. Existing callers pass no key, so their behaviour and tests are unchanged.

- None — built to the plan in #5723.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. Client-side admin panels only; they read three existing GET routes and write nothing.
- Immutable pre-lock key source and mutable under-lock re-read: N/A, no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A, no claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5706 (the shared hook) and PR #5722 (last change to `operations-panel.tsx`), both merged; their tests (`usage-panel-auto-load`, `health-diagnostics-auto-load`, `mappings-panel-auto-load`, `xero-panels-action-attention`) pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

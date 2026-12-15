## Plan Deviation

Neither item is material and neither was put to the owner. Each is a choice the lane approved in its review of #5814; neither is an owner decision.

- The full `pnpm run build` was not run in the agent sandbox before the self-test, as step 5 of the plan asked: the sandbox has 4 GiB of memory and the full Turbopack compile passes 3.5 GiB. The self-test was run directly with the "Production build" job's environment; it does its own seeded `next build` of the planted route. The "Production build" job on #5814 runs the full order. Lane-approved in its review of #5814.
- Two additions the plan did not list, each needed by it: the `Info:` title label (Next's printer writes three labels, and the block-boundary rule must end a block above each), and the declaration of the new export `carriesBoundaryMessage` in `scripts/ci/server-only-boundary-selftest.d.mts` (the export-parity test fails without it). Lane-approved in its review of #5814.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No counterpart writers; CI self-test and its unit test only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

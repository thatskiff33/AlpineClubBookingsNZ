## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. A pnpm setting and a maintenance register only; no application file changes, so no writer, lock key or order changes.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5644 (the fix for #5642) added the exclusion this removes, and #5840 is the most recent change to `pnpm-lock.yaml`; it left `cross-spawn` on 7.1.2. Neither touches a writer. None of the last ten merges on `main` changes `pnpm-workspace.yaml` or `pnpm-lock.yaml`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

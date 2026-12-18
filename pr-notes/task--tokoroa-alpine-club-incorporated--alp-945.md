## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changed. The tool pack files are on a sensitive path because they hold the diagnostics tools' read-only SQL; this PR changes only their declarations (`personalDetail`, `searchHitRefs`) and description text, and no query. Every diagnostics tool is still read-only; no lock key is added or reordered.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock is taken by the changed code. The consent ledger is built in memory per request and is never stored.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect. A refused tool call writes its usual audit row and reads nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: of the last ten merges on `main` (#5857, #5834, #5849, #5830, #5856, #5853, #5843, #5854, #5852, #5851) only #5830, the AI Diagnostics key card, touches diagnostics files, and it changes no tool, gate, transaction or writer (this branch already contains it). Sekreton ALP-944 works in the same area on `tools/provision-role.ts`, readiness and grants, none of which this PR edits.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

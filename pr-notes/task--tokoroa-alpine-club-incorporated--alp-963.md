## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. Test files and `docs/TESTING.md` only; no production file changes, so no writer, lock key or order changes.
- Immutable pre-lock key source and mutable under-lock re-read: None: the changed code takes no lock. The suite still runs under the realdb file lock `(4367, 1)` that `vitest.setup.ts` applies, unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition is added or changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5741 (the single realdb timeout policy, which already covers this issue's teardown half) and #4367 (realdb files take turns on the race database) are the counterpart test-harness changes; this PR changes neither. None of the last ten merges on `main` touches subscription billing or the age-up suite.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1100`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the chore template update and delete, which take only the per-lodge key through `acquireLodgeCapacityLock` (`INV-LOCK-001`, `INV-LOCK-002`). Both transactions are unchanged; only the answer to one that throws changes, so the writer index needs no new row (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The chore's `lodgeId` is read before the lock (now inside the `try`, so a fault there is logged too) and the chore is read again under it.
- Status-guarded claim and proof that a lost claim runs no side effect: none; a chore has no status claim. Every answer other than success returns before the audit row, and the route tests check that no audit row is written.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged pull requests on the changed source files, #6041, #6035, #6034, #6022, #6015, #6014, #6012, #5992, #5645 and #5539, are screen wording and page moves; the two before them on this route, #5486 and #5461, changed its inputs and not its lock. Roster save, confirm and email hold the same key, pinned by `roster-lock-contract.test.ts`, which passes. The busy 503 is `transactionContendedResponse` (`INV-LOCK-006`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1083`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The three audit histories only read, through the SELECT-only role and its existing read-only transaction. This changes how one returned column is checked after the query; no query, lock tier, key or site is added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable, because nothing takes a lock.
- Status-guarded claim and proof that a lost claim runs no side effect: Not applicable, because nothing is claimed or written.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged pull requests in this subsystem: #6045, #6048, #6036, #5985, #5927, #5915, #5908, #5902, #5896, #5885. Only #6036 changed the source files edited here; it added `projectAuditActionCode`, which this change reuses. The only unmerged branch pushed to GitHub that touches the subsystem is ALP-1077's, in `finance-recovery-scenarios.ts` and `finance-pack.test.ts`; this change edits neither, and the two branches merge cleanly. Blue/green: no migration, grant or stored value changes, so both colours can run side by side.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

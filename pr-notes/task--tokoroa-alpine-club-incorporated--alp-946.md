<!-- Sekreton ALP-946: this pull request's notes file, named from its expected
     head ref `task/tokoroa-alpine-club-incorporated/alp-946`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The six new diagnostics entries only read, through the SELECT-only role and its existing read-only transaction. No lock tier, key or site is added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable, because nothing takes a lock.
- Status-guarded claim and proof that a lost claim runs no side effect: No database claim. The limit of three event-actor lookups is a counter in one request's in-memory session, taken before the read with no `await` between the check and the count. The same session counts the events found and named, for the line under the answer; nothing is stored.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The new grants go out through the existing deploy step `provision_ai_diagnostics_role` (#5866), which this change does not edit; it adds one relation (`EmailLog`) to the declared list and one column to `AuditLog`. Last merged pull requests in this subsystem: #5985, #5927, #5915, #5908, #5902, #5896, #5885, #5866, #5860, #5858. None adds a lock or a role writer. Blue/green: between the grant step and cutover the old colour sees two grants it does not declare and refuses record lookups, per call; nothing else is affected.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

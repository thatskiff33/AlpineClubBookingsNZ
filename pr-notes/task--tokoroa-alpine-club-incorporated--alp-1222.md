<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1222`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None added or changed. The member and booking sync run the same reconciles in the same order; the change reads one field of each answer afterwards and words the message from it. No transaction, advisory lock, key or order is touched (INV-LOCK-001, INV-LOCK-002), so the locking guide gains no writer to register (INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The field is read after the reconcile has returned, outside every lock.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim is added, removed or reworded.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `src/lib/xero-sync-now.ts` and `src/lib/xero-inbound`: #6197, #6162, #6161, #6143, #6121, #6131, #6112, #6101, #6100, #6096. #6131 added the task-close reading that sends an officer to this sync, #6161 its retry's alert and #6162 the rule for when an answer is incomplete; this change only reads the field they set. Open pull requests could not be listed from this sandbox, so the unmerged branches on the read-only remote were compared instead: none edits `xero-sync-now.ts`, `reconcile-operation.ts` or `never-arrived-reread-alert.ts`. Tests: `xero-sync-now.test.ts`, `late-cash-reread-alert.test.ts`, `xero-inbound-reconcile-operation.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

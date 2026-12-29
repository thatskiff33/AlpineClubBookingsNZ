<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1342`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None added or changed. The inbound cycle, which the cron and the webhook kick also run, makes the same reconciles in the same order under the same run claim. It now also notes, in memory, which invoices were answered in part. The member and booking sync read two more tables before and after. No transaction, advisory lock, key or order is touched (INV-LOCK-001, INV-LOCK-002), so the locking guide gains no writer to register (INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Each answer is noted after its reconcile has returned, and the two comparison reads run outside every lock.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim is added, removed or reworded.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `src/lib/xero-sync-now.ts` and `src/lib/xero-inbound`: #6200, #6197, #6162, #6161, #6143, #6121, #6131, #6112, #6101, #6100. #6200 added the member and booking wording this reuses, and #6162 the rule for when an answer is incomplete; this change only reads the field they set. Open on 30 Dec 2026: #6202 and #6193, and neither touches these files. The cycle's result gains one field, which older stored cron runs lack and no reader needs. Tests: `xero-sync-now.test.ts`, `xero-inbound-reconciliation.test.ts`, `xero-cron-runner.test.ts`, `xero-inbound-run-claim.realdb.test.ts`, `xero-inbound-cycle-caller-census.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

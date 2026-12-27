<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1200`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Everything here reads: the appeal outcome (`readApprovedAppealOutcomes`), its wording, and the ledger census's own read. No advisory lock, transaction, write or raw SQL is added, moved or removed (`INV-LOCK-001`, `INV-LOCK-002`), so the locking guide's writer index and the `advisory-lock-guard.test.ts` inventory need no entry (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: None. No lock is taken. The reader loads all of a payment's appeals, recovery rows and refunds in separate statements, as it did before, so a refund landing between them can show the older figure until the next load. No money decision reads this figure: an appeal's ceiling and "Refunds owed" have their own readers, and those are unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: None. Nothing is claimed and there is no side effect.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6112, #6116, #6115, #6114, #6123, #6109, #6103, #6088, #6049, #6045. #6112 (late transfers after a dismissed task) shares six source files with this change: the ledger census's three files, `cancel-card-refund-shortfall-status.ts`, `connection-shapes/finance-payments.ts` and `mcp/catalogue/finance-money.ts`. Its edits there concern bank receipts that never arrived and later-transfer tasks; these concern appeals and which card refund failed. `main` at `3a90ad933c`, which holds it, is merged in without conflicts, and the census tests of both pass together. #6116 (credit duplicate warnings) shares the refund-request catalogue text and shape only. #6114 (ALP-1192) gave members this figure and left out the cases closed here. #6115 (a card refund held when others already cover the debts), #6109 (declined appeal refunds), #6103 and #6088 write the rows, keys and closes this reads, and none of their writers is touched. Open pull requests on 27 December 2026: #6121 (undoing a retired refund note) shares two documents only. #6128 and #6129 share none of these files. The real sequences are proven on PostgreSQL, with Stripe stubbed: a refund that fails later by `card-refund-failed-later.realdb.test.ts`, and one that fails after the club paid the debt another way by `card-refund-failed-later-after-paid-another-way.realdb.test.ts`. No schema change: old and new code read the same rows, and each shows its own figure until the old one stops.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

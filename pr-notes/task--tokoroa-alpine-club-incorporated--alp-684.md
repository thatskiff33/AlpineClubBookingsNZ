<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-684`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The nightly voided-note follow-up, a person's pick and answer on Stuck States, and the follow-up's completion stay global-cohort settlement writers (`INV-LOCK-001`). They now also handle a refund request's own note. The order is unchanged (`INV-LOCK-002`): global `pg_advisory_xact_lock(1)`, then the `Payment` row, then the re-classification, and a marker on the `XeroObjectLink` row last with `FOR UPDATE NOWAIT`. No key, lock site or order is added, so the register is unchanged (`INV-LOCK-003`); the section "Voided bank-transfer refund note follow-up" in `docs/CONCURRENCY_AND_LOCKING.md` now covers the request role.
- Immutable pre-lock key source and mutable under-lock re-read: The link's `localId` (the payment) is immutable. The unlocked classification only decides whether to take the locks. The note's state, the request's own notes, its hand-back line, its unfinished note creates and the payment's refund detail are all read again after `lock(1)` and the `Payment` row.
- Status-guarded claim and proof that a lost claim runs no side effect: The claim is the follow-up's unique occurrence key `bank-refund-void:<payment>:<note>`, inserted with `skipDuplicates` before any money moves; a lost claim returns having written nothing. Completion keeps its status-guarded claim on the task, and the fresh note's queue row is written in that transaction: it queues a new row or refuses, and a refusal rolls the answer back. `refund-request-void-follow-up.realdb.test.ts` proves two runs at once, one transaction per note, and a second run that moves nothing, on real PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files, read from `main`'s history: #6238, #6239, #6224, #6152, #6155, #6156, #6121, #6130, #6114, #6123. Read as they stand on `main`, not one by one; open pull requests could not be listed from this sandbox. #5724's rule for cover released by a refund-note manifest does not apply: nothing here releases any, and a request's re-raised note records its conflict as documented. Counterparts: #4161's link heal, the inbound recount (`repairRefundedPaymentBusinessState`), the inbound void (`Payment` row, then link), retirement and its undo, the outbox worker and the retry doors. No schema change. The previous release reads no context on a request's follow-up, so it can dismiss one and cannot complete one; its recount can put the undone amount back on a total, and this release's next recount takes it off again (tested).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-958`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No advisory lock. The booking edit's marks are status-guarded `updateMany` statements on `XeroSyncOperation.invoiceEmailDelivery` alone, each committing by itself after the edit's own transaction. They are in no tier (`INV-LOCK-001`), so there is no order to compose and no key is minted (`INV-LOCK-002`), and there is no site to register (`INV-LOCK-003`). No status, claim or money moves.
- Immutable pre-lock key source and mutable under-lock re-read: The rows are matched by the invoice's correlation key, built from the booking id, and the payment id; neither changes. PostgreSQL re-checks each statement's status and instruction guard on the row as another writer left it. The run re-reads the instruction before it decides on the email.
- Status-guarded claim and proof that a lost claim runs no side effect: The outbox claim (PENDING to RUNNING) and the officer's Retry claim (FAILED or PARTIAL to RUNNING) are unchanged, and neither writes the instruction. A mark that matches no row writes nothing and has no side effect; it can only withhold an email, never send one.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #5834, #5837, #5831, #5783, #5769, #5746, #5761, #5747, #5734, #5737. #5599 (merged 30 Nov 2026) added the marking this extends; nothing else writes the instruction after a create is queued. #6008, merged into this branch, changes only refund-note retries. Open pull requests could not be listed from the build environment. Counterpart writers are tabulated in `docs/CONCURRENCY_AND_LOCKING.md`, "A booking edit marks the primary invoice creates before it"; `ib-unlinked-fee-ask.realdb.test.ts` proves them on PostgreSQL. No schema change, so the deployed code reads every row as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

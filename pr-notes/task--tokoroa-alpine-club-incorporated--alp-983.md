<!-- #5308: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One existing settlement-money writer changes, the old whole-group branch of `closeGroupCardRefundPaidAnotherWay`. It still takes global `pg_advisory_xact_lock(1)` first through `lockDeadCardRefundRow` (`INV-LOCK-001` tier), then each joiner's `Payment` row, now all in booking-id order before the first write (`INV-LOCK-002`). No advisory key, tier or transaction budget is added, so nothing joins `INV-LOCK-003`'s register.
- Immutable pre-lock key source and mutable under-lock re-read: The settlement id comes from the row's own key. The settlement, each joiner's booking, its payment, refunds made or owed, open hand-backs and ledger line are read under the locks, and the split is decided from those reads alone.
- Status-guarded claim and proof that a lost claim runs no side effect: The divided plan is written by the settlement's existing guarded flip (`updateMany` on the status read), and the row by `deadRowClaimWhere`. Every refusal is thrown inside the one transaction; `card-refund-group-settle.realdb.test.ts` compares settlement, row, payments, tasks, ledger lines, Xero rows, events and audit before and after five refusals, and after a second close.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6238, #6256, #6208, #6209, #6152, #6115, #6124, #6088, #6049, #6045. Their code was read as it stands on `main`, not PR by PR. Counterparts unchanged: the group cancel's loop and its card replay still skip a share already written. The open ALP-1454 branch touches the same subsystem. The previous release reads a divided plan correctly: `deserializeRefundPlan` skips every value that is not whole cents, which is what `dividedFrom` is.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

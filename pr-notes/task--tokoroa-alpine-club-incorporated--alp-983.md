<!-- #5308: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

- `INV-PAY-197` is a new entry. The brief asked for the existing invariant line to be updated, and `INV-PAY-153` has no room left in its word budget. The rule it records is the owner's decision (#5631): https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5631#issuecomment-7275162155

- A joiner who cancelled their own booking and has had money back, is owed it, or has a refund recorded on that cancellation makes the close refuse, with nothing written and the booking named. The owner's decision (https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5631#issuecomment-7275162155) does not cover that case. This is the lane's engineering decision (2 January 2027), not the owner's: it can never pay twice, and the owner judges a real case if one ever appears.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One existing settlement-money writer changes, the old whole-group branch of `closeGroupCardRefundPaidAnotherWay`. It still takes global `pg_advisory_xact_lock(1)` first through `lockDeadCardRefundRow` (`INV-LOCK-001` tier), then the dead row's own `Payment` row as before, then each joiner's `Payment` row, now all in booking-id order before the first write (`INV-LOCK-002`). The first of those can itself be a joiner's, which is safe against every other holder of `lock(1)`. Stated limit: two Xero writers (`modification-note-status-write.ts`, `xero-payment-first-completion.ts`) lock several `Payment` rows without it, sorted by payment id. They mainly lock bank-transfer payments; if one ever held two of a group's card joiners, PostgreSQL would abort one side whole. No advisory key, tier or transaction budget is added, so nothing joins `INV-LOCK-003`'s register.
- Immutable pre-lock key source and mutable under-lock re-read: The settlement id comes from the row's own key. The settlement, each joiner's booking, its payment, refunds made or owed, every open hand-back, its own cancellation's record and ledger line are read under the locks, and the split is decided from those reads alone.
- Status-guarded claim and proof that a lost claim runs no side effect: The divided plan is written by the settlement's existing guarded flip (`updateMany` on the status read), and the row by `deadRowClaimWhere`. Every refusal is thrown inside the one transaction; `card-refund-group-settle.realdb.test.ts` compares settlement, row, payments, tasks, ledger lines, Xero rows, events and audit before and after seven refusals, and after a second close.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6264, #6272, #6238, #6261, #6256, #6252, #6246, #6232, #6208, #6209. Their code was read as it stands on `main`, not PR by PR, except #6272, which was read as a change because it conflicted: both census changes are kept, and its trial run takes no new lock here and reads a divided plan as the one refund it was. Counterparts unchanged: the group cancel's loop keeps its guarded claim on active joiners, and the card replay still skips a share already written. The open ALP-1454 branch touches the same subsystem. The previous release reads a divided plan correctly: `deserializeRefundPlan` skips every value that is not whole cents, which is what `dividedFrom` is.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

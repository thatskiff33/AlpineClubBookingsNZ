<!-- ALP-1408: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one existing writer, the inbound applied-credit repair (`repairAccountCreditAllocationBusinessState`), narrowed: it now writes no credit row for any cancelled booking. It keeps the per-member credit ledger key alone (`INV-LOCK-001`). No new advisory key, order (`INV-LOCK-002`) or registered site (`INV-LOCK-003`). Under that key, and only for a change to a cancelled booking, it now inserts two `AlertCooldown` rows (`xero-cancelled-credit-told.ts`): the alert as owed, and the position it leaves. Both keys carry a new random id, so no other writer can hold them, neither insert can wait, and neither can abort the transaction.
- Immutable pre-lock key source and mutable under-lock re-read: the booking owner's member key, as before. Under it, the repair (its reads now in `cancelled-booking-credit.ts`) reads the cancellation's restore rows and, where there are none, the booking's status. That status read replaces a read of the same booking with its payment, in the same place. For a cancelled booking it also reads what an overpayment holds of its credit, under the same lock. Where the cancelled booking has no applied row, the member whose key is held is passed to the slice repair as the owner, and the note must still be that member's one funding lot. It reads the booking's earlier told records under the same key, which orders them. For a note found by its ended allocation links, the booking's status is read first under that key, and a live booking is left before anything else is read or written. The daily `xero-credit-sync-checker.ts` stays read-only and takes no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: the repair claims nothing. It sends only after its own transaction commits, through the alert's own once-ever claim (`INV-INT-042`); a lost claim sends nothing, and a stop or a failed send is the payments cron's sweep's. A sync that commits before a cancel sees a live booking and follows Xero, as before.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten on `credit-note-repairs.ts` are #6223, #6209, #6031, #5828, #5801, #5765, #5714, #5647, #5609 and #5544. Open pull requests could not be listed from the build sandbox, which has no GitHub login. #6223 (ALP-1294) added the change-only alerts this extends; #5828 (ALP-916) the restore-row read, unchanged. Counterparts: every cancel that finds credit on the booking settles it in the transaction that sets it cancelled, except a group organiser's, whose joiners can hold none; the allocation engine still asks `appliedCreditSettledByCancel`, which is not changed. Tests: `cancelled-booking-invoice.realdb.test.ts`, `ib-capacity-cancel-credit-restore.realdb.test.ts`, `xero-inbound-applied-credit-repair.test.ts`, `xero-cancelled-credit-told.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

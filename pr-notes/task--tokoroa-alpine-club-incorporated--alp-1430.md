<!-- ALP-1430: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one existing writer, the inbound applied-credit repair (`repairAccountCreditAllocationBusinessState`), on the per-member credit ledger key alone, as before (`INV-LOCK-001`). No new advisory key, order (`INV-LOCK-002`) or registered site (`INV-LOCK-003`). The give-back's check (`repairLegacyAppliedCreditNoteAllocationsForBooking`) runs under the key its callers already hold.
- Immutable pre-lock key source and mutable under-lock re-read: the booking owner's member id, read before the key as before. It is now read again under the key, and a booking a member merge has moved is refused. Under the key, through the transaction: the slices, their credits' free cents, the note's link to the Payment, waiting receipts and grant notes, the applied rows and the balance. Before the transactions only the target list is read (which payment each invoice belongs to), and each target is judged again under the key.
- Status-guarded claim and proof that a lost claim runs no side effect: the repair claims nothing and sends nothing inside its transaction. It throws busy, writing nothing, while the deallocation fence stands or while the allocation engine has written its slices and not yet stamped the applied rows.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten on `credit-note-repairs.ts` are #6242, #6223, #6209, #6031, #5828, #5801, #5765, #5714, #5647 and #5609; on the slice repair and the give-back worker, #6242, #6155, #5926, #5609, #4443, #4251, #4257, #3882, #3654 and #3480. Open pull requests could not be listed from the build sandbox, which has no GitHub login; #6238 and #6239 are known to be open and touch the Xero and payment docs. Counterparts: the allocation engine (slices, then Xero, then the stamp, each under the key), its give-back worker, a cancel's restore and a member merge. Tests: `xero-minted-credit-note-sync.realdb.test.ts`, `cancelled-booking-invoice.realdb.test.ts`, `xero-inbound-applied-credit-repair.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

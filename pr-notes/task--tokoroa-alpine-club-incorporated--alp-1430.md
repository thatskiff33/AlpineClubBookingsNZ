<!-- ALP-1430: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one existing writer, the inbound applied-credit repair (`repairAccountCreditAllocationBusinessState`), on the per-member credit ledger key alone, as before (`INV-LOCK-001`). No new advisory key, order (`INV-LOCK-002`) or registered site (`INV-LOCK-003`). The give-back's check (`repairLegacyAppliedCreditNoteAllocationsForBooking`) runs under the key its callers already hold.
- Immutable pre-lock key source and mutable under-lock re-read: the booking owner's member id, read before the key as before. It is now read again under the key, and a booking a member merge has moved is refused. Under the key, through the transaction: the slices, their credits' free cents, the note's link to the Payment, waiting receipts and grant notes, the applied rows and the balance. Before the transactions the target list is read: which payment each invoice belongs to, and which of the app's records the reading no longer shows. Under the key a removal is judged again, by finding those records still active and unwritten since; an amount Xero does show is taken as read and is not checked for age (ALP-1409).
- Status-guarded claim and proof that a lost claim runs no side effect: the repair claims nothing and sends nothing inside its transaction. It throws busy, writing nothing, while the deallocation fence stands, while the allocation engine has written its slices and not yet stamped the applied rows, where the record behind a removal is newer than the question to Xero, and where that record changed before the key was held. A note the app made, put on any live booking (the same one or another) after a synced removal, fails, writing nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten on `credit-note-repairs.ts` are #6271, #6242, #6223, #6209, #6031, #5828, #5801, #5765, #5714 and #5647; on the slice repair and the give-back worker, #6242, #6155, #5926, #5609, #4443, #4251, #4257, #3882, #3654 and #3480. Open pull requests could not be listed from the build sandbox, which has no GitHub login. Merged since and read again beside this change (`main` at 1396574f97): #6238, #6239, #6258, #6261 and #6271; see the section below. Counterparts: the allocation engine (slices, then Xero, then the stamp, each under the key), its give-back worker, a cancel's restore and a member merge. Tests: `xero-minted-credit-note-sync.realdb.test.ts`, `cancelled-booking-invoice.realdb.test.ts`, `xero-inbound-applied-credit-repair.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Read Again After Merging Main

`main` at 1396574f97 was merged in, and the code #6238, #6239, #6258, #6261 and #6271 changed was read beside this change. This change's rule is `INV-PAY-198`; `main` took 195 to 197 first.

- `src/lib/xero-inbound/credit-note-repairs.ts`: those pull requests change only the refunded-total half (`repairRefundedPaymentsDeciding` and its alerts), which decides a payment's refunded amount. This change is in the other half, `repairAccountCreditAllocationBusinessState`, which decides applied credit. The two share no row they write: one writes `Payment.refundedAmountCents` and status under the Payment row lock, the other `BOOKING_APPLIED` credit rows, note slices and `creditAppliedCents` under the member's credit key. The merge was clean in this file.
- `src/lib/xero-inbound/linked-refunded-total.ts`: counts a payment's refunds from allocation links with the role `MODIFICATION_CREDIT_NOTE_ALLOCATION` (and role-less ones not on a Payment). The record this change keeps (`INV-PAY-198`) is written only under `APPLIED_CREDIT_ALLOCATION` and `APPLIED_CREDIT_REMAINDER_ALLOCATION`, so a cut, a rise or a moved record here can never be counted as a refund there.
- `src/lib/xero-inbound/note-only-beside-rows.ts` (`INV-PAY-196`): reads a bank transfer's `REFUND_CREDIT_NOTE` notes, its refund rows, and credit a booking issued (`CANCELLATION_REFUND`, `BOOKING_MODIFICATION_REFUND` with a source booking). A note the app makes from account credit has the role `APPLIED_CREDIT_REMAINDER_NOTE`, and the rows this change writes are `BOOKING_APPLIED` with no source booking, so neither is read as a refund that a note may repeat, and nothing is held for them.

Checked on PostgreSQL after the merge: `xero-minted-credit-note-sync.realdb.test.ts`, `cancelled-booking-invoice.realdb.test.ts` and `xero-shared-note-counted-once.realdb.test.ts` pass.

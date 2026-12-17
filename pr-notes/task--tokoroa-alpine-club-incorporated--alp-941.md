## Plan Deviation

- None - built to the approved plan (revision 3) with no material deviation; the description's Summary lists where a helper or a test landed in a different file from the one the plan named.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock key or acquisition order changes. The one writer this diff touches is the hand-recorded settle (`prepareManualSettlement` in `src/lib/payment-reconciliation.ts`), which still runs under global `pg_advisory_xact_lock(1)`, then the per-lodge capacity lock, then the member-credit lock (`INV-LOCK-001`, `INV-LOCK-002`). The change there is the text of one refusal it throws, now built by `manualPaymentStatusRefusal`. Every other changed file is read-only: the booking page's narrative and timeline, and the payment-link page's read, which now also counts the payment's captured ledger rows.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The refusal is thrown from the same place, after the locks are held and the booking has been re-read; only its wording differs. The new `bookingPaymentTaken` rule is a pure function over rows the pages already load and takes no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim is added, removed or reordered. The refusal still throws before the settlement body writes anything, so the transaction rolls back as before; `manual-booking-payment.test.ts` asserts the refusal and its new wording.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs touching these payment files: #5788, #5650, #5545, #5574, #5571, #5515, #5549, #5471, #5385, #5460. None is affected: this PR changes no lock, transaction, state transition or outbox write, so there is no counterpart writer to reconcile and no lock inventory entry to update (`INV-LOCK-003`). Open PRs could not be listed from this run, which has no GitHub access; the limit is stated in "Commands Not Run And Why".
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

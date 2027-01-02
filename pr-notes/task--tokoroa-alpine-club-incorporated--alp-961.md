## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: the paid cancel's claim (booking lifecycle and settlement money) already holds global `lock(1)`, lodge, member credit, then the `Payment` row (`INV-LOCK-001`, `INV-LOCK-002`). The captured-row write and its journal receipt now run inside that claim, re-taking only the `Payment` row it holds. No new key, order, participant or acquisition site (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the payment id comes from the booking re-read under the claim's locks. `seedUnevidencedCardCapture` re-reads the payment and its rows under the `Payment` row lock before it decides to write.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. A repeat cancel finds the booking CANCELLED under `lock(1)` and returns 409 before any credit, row or receipt. All of them commit or roll back with the claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last ten merged on `booking-cancel.ts`, `group-cancel.ts`, `payment-transactions.ts` and `payment-transaction-status.ts`: #6273, #6238, #6246, #6208, #6209, #6193, #6152, #6198, #6173 and #6112. None changes when the missing card row is written. Open: #6280 edits `booking-cancel.ts` elsewhere (after-commit clean-up and the never-captured cancel), not the credit branch; #6279, #6282 and #6283 overlap only in shared docs. Counterpart writers: an edit hand-back's raise and the other credit and hand-back closes use the same one writer. A card capture waits on the `Payment` row, then counts beside the row. A capture that lands first is #5665, next in ALP-1504.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

**Group cancel cannot meet the gap.** `recordGroupCancelRefundOnRows` is called
only when the child payment holds an `ORGANISER_SHARE_RECEIPT_REASON` row.
`syncOrganiserExtraInvoiceCash` is that row's only writer and always writes it
SUCCEEDED, PARTIALLY_REFUNDED or REFUNDED, which all count as captured. Its
reversal fails only the extra-invoice rows. Every other child takes the direct
payment update and never allocates.

**Mutation evidence.** Each change was made alone, seen red, then restored.

- Drop `journal` from the cancel's allocation: all six "cancel for credit
  without a Stripe record" cases in `modification-refund-prepersist.realdb.test.ts`
  fail, the seeding ones with `RefundAllocationExceedsCapturedError`. So do two
  cases in `booking-cancel.test.ts`: "creates the local credit first, then queues
  the Xero account-credit note" and "cancels outstanding additional payment
  intents and marks them failed on credit refunds".
- Drop `journal` from the edit review's account credit: "an edit financial review
  settled as account credit after a cancellation" fails.
- Disable the allocator's receipt catch-up: the "already holding
  intentlessCapture" cancel case fails.

**Independent reviews** (both Claude Opus 5.6 at high effort; neither wrote the code).

- Money and locks, read 31624ae19b, 6fbf9686f1 and f232c42237; READY. Found two
  stale unit assertions and a missing receipt catch-up case: fixed. Found that a
  payment holding a failed card attempt and an unpaid top-up would still refuse:
  rejected, and the reviewer agreed. No writer leaves a SUCCEEDED card payment
  with a positive amount, a FAILED primary, nothing captured and an unpaid
  top-up, except an organiser-paid child, which never takes account credit:
  raising the top-up recounts the payment to FAILED. Data holding that shape
  gets a refusal that rolls back, never wrong money.
- Correctness, `INV-SSOT` and docs, read the same three heads; READY. Found the
  false edit-review limit, guide wording that missed a later payment, stale
  caller lists, and changelog and comment wording: all fixed.

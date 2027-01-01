<!-- ALP-1394: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Joining fee money journal. One new row lock, `lockJoiningFeeCharges` on `MemberJoiningFeeCharge`, `FOR NO KEY UPDATE`, in id order, registered in `advisory-lock-guard.test.ts` (`INV-LOCK-003`). It comes after `lock(1)`, the season key and the subscription charge rows, and before a member's credit key, `MemberSubscription` and `Member` (`INV-LOCK-002`). No advisory key is added and none is taken by these writers, because no revenue moves (`INV-LOCK-001`). A member merge takes both members' fee rows straight after their charges.
- Immutable pre-lock key source and mutable under-lock re-read: The fee is found by the Xero invoice id, outside the transaction. Under its row the invoice it names is read again, and a fee that no longer names it is left alone. The sender's record of its new invoice reads the row and the recorded voids under the same lock.
- Status-guarded claim and proof that a lost claim runs no side effect: A fee's row is created by `INSERT … ON CONFLICT DO NOTHING` on the member's id, so of two charges one waits and then invoices the amount the first recorded. A payment posts once by its own Xero id, and a reversal once by the journal's unique key. The sweep claims its six-hour slot in one guarded write before any Xero call.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges, or all there are, on each file. `subscription-posting.ts`: #6245, #6232. `subscription-xero-receipts.ts` and `joining-fee-charge.ts`: #6232. `xero-entrance-fee-invoices.ts`: #6239, #6155, #5822, #5713, #5153, #4443, #3654, #3124, #3071, #2845. `xero-inbound/invoice.ts`: #6245, #6232, #6229, #6203, #6112, #6100, #6031, #5761, #5547, #5555. `xero-inbound/payment.ts`: #6232, #5761, #5547, #5555, #4596, #1330. `xero-inbound/event-processing.ts`: #6203, #6112, #5555, #5418, #5176, #5080, #5027, #4596, #4437, #4443. `member-merge.ts`: #6232, #6184, #6154, #6061, #5956, #5801, #5809, #5547, #5427, #5050. `nomination.ts`: #6232, #5927, #5626, #5547, #5555, #5428, #5119, #5114, #5100, #5075.
  #6232 set the charge row's place in the order, which the fee row follows, and #6245 the standing of a charge, which a fee now shares. #6239 and #6155 hold an unanswered document back by its operation: unchanged, and the sender still looks in Xero by reference before it makes an invoice.
  Counterparts of the fee row are each other and the member merge. `joining-fee-ledger.realdb.test.ts` races them on PostgreSQL 17: two charges at once, a payment read against a void, a payment against a merge, and a merge while an invoice is being made.
  The old release can run beside this one. It never names the new table. What it leaves (a fee with no row, an invoice its row does not name, a payment event used up) is put right from its own records by the next read, charge or merge, or by the sweep.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The Xero note sync's read of which payment each allocated invoice names is replaced; it stays a plain read on the root client, outside any transaction. No lock, key, tier, order or registered site is added, moved or removed (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The payment ids found here choose which payments the recount decides and, for a note that no booking's payment anchors and no row counts, which payment its amount is added to. The recount reads each payment row, its links and its notes itself, and re-reads the note's rows under the Payment row lock as before. A retry finds the payments again through the same function.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The recount's claim still matches id, status, amount, refunded amount and updatedAt, retries a miss once from fresh reads and then fails the event. A linked bank transfer named here for the first time goes through that same claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open in `src/lib/xero-inbound/`, in other files: #6283 (ALP-1430: cancelled-booking-credit, credit-note-repairs, credit-note, note-targets-by-payment) and #6279 (ALP-684: credit-note-bank-transfer-floor, held-refund-answers, note-only-beside-rows, refund-request-paid-back). Last ten merged on the changed production file and the rule's file: #6121 #6100 #6091 #5765 #5647 #5532 #5231 #5017 #4472 #4169. Recent merges elsewhere in that directory: #6271 #6238 #6261 #6258 #6245 #6242 #6232 #6223 #6229 #6234. Counterpart writers read and unchanged: the allocation write, its removal, the note status write, the kept settle, cancellation and the outbound allocation completion; the allocation write, its removal, the note status write and the outbound completion already lock by this rule's bank-transfer half (`bankTransferPaymentIdsOfInvoices`). 38 real-database files that drive the sync or the recount gave identical results before and after (998 cases), `ib-settle-from-cash`, `card-recount-earlier-edit-note` and `xero-shared-note-counted-once` among them.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

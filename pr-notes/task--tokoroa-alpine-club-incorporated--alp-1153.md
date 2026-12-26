<!-- ALP-1153: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1153`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One settlement-money writer changes, the inbound Internet Banking settle (`syncInternetBankingPaymentsForPaidInvoice`), and only in which of an invoice's payments it takes first: the one holding the invoice, then the rest by id. `INV-LOCK-001`: it stays a global-cohort transition. `INV-LOCK-002`: the order inside each payment's transaction is unchanged, `lock(1)`, the lodge key, the owner's credit key for a member's booking, then the `Payment` row. Each payment has its own transaction, which commits or rolls back before the next one starts, so no two payments' locks are ever held at once and the new order adds no lock edge. `INV-LOCK-003`: no advisory key, call site or participant is added or removed.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The lodge key comes from the booking's immutable lodge, and every figure is read again under the locks. The order is chosen from the unlocked read of the payments, as the list itself always was. If a payment is stamped with the invoice between that read and its turn, the unique `Payment.xeroInvoiceId` still refuses a second one, the event fails, and its retry reads the holder first.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A refused payment's transaction rolls back whole, so it leaves no receipt, credit or task. `organisation-late-capacity-hand-back.realdb.test.ts` forces both read orders against PostgreSQL, for a booking with no beds left and for one already cancelled: the holder's cash is owed back once and the other payment stays pending.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `invoice-paid-effects.ts`: #6079, #6065, #6053, #5855, #5788, #5609, #5532, #5460, #5175, #5231. On `bank-transfer-payment-of-invoice.ts`: the latest is #5647, the shared credit note's payment. #6065 (ALP-1111) wrote the organisation hand-back and the test that failed by chance; #6079 (ALP-1117) added the later-transfer hand-back, which runs inside the same transaction and is unchanged. Open pull requests could not be listed from the build machine. Counterpart writers read: the zero-cash arm of the same function, the invoice sync's own stamp (`syncLinkedPaymentInvoiceMetadata`), the group settle, and the note sync's allocation write and removal. While a deploy runs both versions, an old server can still take the other payment first and fail the event; the retry on the new version settles the holder.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

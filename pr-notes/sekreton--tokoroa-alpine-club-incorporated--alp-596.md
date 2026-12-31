## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: the operator back-post (`lockBookingForBackPost`) is unchanged: global `lock(1)`, the lodge key, the sorted member credit keys, the Payment row, the Booking row (`INV-LOCK-001`, `INV-LOCK-002`). Its transaction now also inserts a pre-ledger payment's missing `PaymentTransaction` rows and a proven refund's `PaymentRefund` row, both under that Payment row. No lock site or key is added (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The rows are seeded after every lock is held, and the booking is read again after that.
- Status-guarded claim and proof that a lost claim runs no side effect: the live seeding writer (`ensurePaymentTransactionsBackfilled`) now inserts with `skipDuplicates` on the unique intent key and reads the payment again. Some live doors call it without the Payment row, so the loser of that race used to get a unique-key error; it now reads the winner's row. An intent whose row is on another payment is still refused, and so is a payment naming one intent as both charges. `booking-ledger-back-post.realdb.test.ts` holds the back-post either side of its insert while the webhook's own lookup seeds the same payment, for apply and for a dry run.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on the source files changed here are #6232, #6223, #6208, #6210, #6213, #6209, #6205, #6152, #6198 and #6155. None conflicts: they change other doors' posting, other branches of the Xero retry and the supplementary-invoice links, and none changes the back-post's order or the seeding writer's insert. #6244 (ALP-1367, merged since and merged into this branch) changes group receipt keys, which nothing here reads.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

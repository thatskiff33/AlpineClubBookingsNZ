<!-- ALP-1424: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one new holder of the global key (`INV-LOCK-001`), `assertGroupCardPaymentCoversDebts#1`: a short `lock(1)` transaction that takes no row lock, writes nothing and commits before the reservation and the Stripe call. The record (`processOrganiserChildRefundOperation#1`) and the bank close (`lockDeadCardRefundRow#1`) keep `lock(1)`, then the Payment row (`INV-LOCK-002`). No new key and no new order. The new site is registered in `advisory-lock-guard`, the writer guide and `docs/audits/lock1-transaction-budgets.md` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the key is the constant global one. The refund row's payment intent is frozen when the debt is written. Stripe's copy of the payment is read before any transaction and passed in as data; which payment settled the group is decided again under the lock on that same data, before a send, in the record and in the bank close. The cap reads refunds made, debts owed and bank closes under `lock(1)`, which each of their writers holds.
- Status-guarded claim and proof that a lost claim runs no side effect: the recovery runner's claim and the close's `deadRowClaimWhere` are unchanged. The record's write of the settlement's status is now also fenced on the payment the refund came out of, so it matches nothing once the settlement is on a later payment.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files are #6247, #6244, #6232, #6208, #6209, #6152, #6049, #6047, #6027 and #5994. #6244 (ALP-1367) and #6247 (ALP-1418) give each later group payment its own receipt and the reader used here as proof; their rule for which receipt posts is unchanged. #6208 (ALP-986) owns the reservation, which still runs after the cap and before Stripe. #6209 (ALP-1352) recounts shared notes after the commit, unchanged. The other six (#6232, #6152, #6049, #6047, #6027, #5994) were listed from history and their diffs not re-read; what was read is the code they left on main that writes the cap's three totals, and each writer there holds `lock(1)`. Open #6248 covers refunds with their own card transaction and shares only documents, by the approved plan; its diff was not read here. Counterparts: the edit, joiner cancel, appeal and group cancel write debts, and `recordOrganiserChildRefundStatus` takes a failed refund back out, all under `lock(1)`. An older release running beside this one refuses these refunds as it does today. Proven in `member-money-group-refunds.realdb.test.ts`, `organiser-child-refund.realdb.test.ts`, `card-refund-group-settle.realdb.test.ts` and `booking-ledger-group-settlement.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

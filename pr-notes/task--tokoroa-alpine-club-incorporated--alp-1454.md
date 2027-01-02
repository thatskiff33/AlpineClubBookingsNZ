## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: settlement money, global `lock(1)` then joiner `Payment` row (`INV-LOCK-001`, `INV-LOCK-002`). The card recorder, failure handler and per-joiner close use their existing transactions. No new acquisition site (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: constant global key, joiner's payment id from the refund or debt. Recheck the payment and refund under lock, group counted refunds and completed bank payments by joiner on that intent, and read the joiners' shares there.
- Status-guarded claim and proof that a lost claim runs no side effect: existing close claim, counted-to-failed transition and refund recorder claims stand. The status `updateMany` requires the same settlement and intent, from SUCCEEDED or PARTIALLY_REFUNDED, plus REFUNDED only on failure. No action depends on winning that update. A miss never touches the replacement, but actual cash on the earlier payment must still be recorded. Two concurrent presses on either side of the close use at most one Stripe key; a failure during intent creation prevents attachment and cancels that intent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: open merge ref #6273 (legacy whole-group split, shared file but different close). Merged into this branch since: #6264 (other bank-close debts) and #6270 (subscriptions), neither touching these production files. Last ten on production files: #6272, #6263 and #6256 preserve the joiner's original payment; #6208 funds it from its receipt; #6209, #6049 and #6047 keep the note and reversal work; #5799, #5627 and #5538 retain retry, close and Xero claims. Including tests, #6247 and #6244 cover later receipts, #6197, #6146 and #6125 concern tools or test execution. No new outbox work, lock order or provider interaction. No backfill: older writers can leave the old status until a later refund change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

**Officer evidence.** With 9000 cents taken, 9000 back by card and 4500 by bank,
the extra 4500 remains `UNAPPLIED_CARD_REFUND` against the joiner's booking and
Stripe refund id (`INV-MONEY-058`). In Admin, Help & system, Audit Log, compare
`booking-payment.card-refund.paid-another-way` (payment, bank amount in metadata)
with `booking.payment.refund_recovered` (booking, $45.00 card recovery in details)
for the same booking. These are separate records, not a double-payment alert.
On both late-success fixtures the `member-money:back-post` trial left the group
out with a 4500-cent PRICE difference on the joiner. Neither the refunded-total
audit nor Stuck States' paid-back-twice list flagged it. ALP-1486 tracks that limit.

**Mutation evidence.** Each change below was made separately, saw the named test
fail, then was restored. The restored suites passed.

- `organiser-child-refund-source.test.ts`: omit bank money, overwrite the first close, remove either intent filter or either status filter on the reads: “counts both bank closes and only this payment's counted refunds to the last cent”. Remove the share limit: “never credits a double return to the other joiner”. Remove the zero floor: “a card return over one share cannot subtract a cent from recorded card cash”. Remove settlement id, current intent or starting status from the write: “leaves a different settlement, intent or starting status alone” (other id, second intent, PENDING and REFUNDED).
- `member-money-group-refunds.realdb.test.ts`: skip the bank refresh: “$45 by card and $45 by bank free the group, not another cent for the earlier joiner”. Skip the card refresh: “a bank return alone leaves the other joiner paid until their card refund, then Internet Banking takes just $45”. Skip the failure refresh or disallow reopening REFUNDED: “the other card refund fails before attaching the replacement”. Drop the failure's intent comparison: “is sent again out of the first payment, when the second is by card” detects the later payment's timestamp changing.

The review repeated five of these on 24e0d7b078: bank money, share limit, current
intent, starting status and the bank refresh. Each turned its named test red. The
bank refresh also fails "two presses after the bank close commits can start only
one payment".

**Checks on 24e0d7b078** (latest `main` merged; only this file changed after it).
80 PostgreSQL cases across the group refund, group close and organiser child refund
suites. 220 unit and contract cases including `advisory-lock-guard`,
`ledger-row-order-census` and `member-money-journal-writer-census`. Production
typecheck, `ci:fast-censuses`, documentation links, index and size budget passed.
ESLint on the changed files: two existing unused parameter warnings. Not run here,
left to the automatic gates: knip, migrations, the full unit suite, build and E2E.
No live providers.

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-857`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None - built to the approved plan: main already settles the edit as account credit (PR #5650), so this pull request adds the proof, the `INV-PAY-171` wording and a changelog fragment, with no production code change.

The brief's order "the seeded row's receipt posted before the credit's journal entries" does not apply on this path: no production code writes `MEMBER_CREDIT` journal lines, and the edit's own journal entries post before `createBookingModificationCredit` runs, so the receipt posts after them. The test instead pins what matters: the receipt collects exactly the live $100 charge (10,000 cents), with the census empty and conservation clean.

Follow-up: the date-change and batch-edit doors pass the same journal context but have no such realdb proof yet. That gap predates this pull request and is queued as Sekreton ALP-879.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changes. The credit path the test drives is unchanged from PR #5650: `createBookingModificationCredit` takes the Payment row lock (`lockPaymentForRefundedTotal`, INV-LOCK-002) before `applyLocalRefundAllocation`, which re-takes it and calls `seedUnevidencedCardCapture` (row write, recount and `postBookingReceipts` under the same lock, then the per-booking member-money lock). INV-LOCK-001 tiers and the INV-LOCK-003 register are untouched.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged: the payment id is the key; the payment and its rows are re-read under the lock (`ensurePaymentTransactionsBackfilled`).
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5650 (the writer under test), #5738 (four-way Dismiss on hand-backs, merged into this branch; no change to the credit path). Proof: `modification-refund-prepersist.realdb.test.ts`, journal yes and no. Open PRs checked by the lane: #5766 edits `src/lib/member-credit.ts` (an inert ledger engine; it moves `lockMemberCreditLedger` to a leaf module with the same key, no behaviour change); #5760, #5765 and #5769 edit other entries in `docs/invariants/payment-and-settlement.md`. None touches `src/lib/payment-transactions.ts`, the edit doors or this test.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

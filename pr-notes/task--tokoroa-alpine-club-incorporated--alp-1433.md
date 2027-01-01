<!-- ALP-1433: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no new writer, key, order or transaction (`INV-LOCK-001`, `INV-LOCK-002`), so no new site to register (`INV-LOCK-003`). The appeal approval, the joiner's cancel and an edit's reduction keep the global `lock(1)` and the Payment row, in the order they take them today. What changes is which card payment they then read.
- Immutable pre-lock key source and mutable under-lock re-read: the key is the constant global one. A refund row's payment intent is frozen when the debt is written. The approval, the cancel and the edit read the joiner's oldest debt, the settlement and its receipts under `lock(1)`. The member's form, the officers' list and the booking page read the same function with no lock, as advice, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The approval still claims the request with its status-guarded `updateMany` and reserves the debt in that transaction. A request over the cap is refused with a 409 before the claim, and the PostgreSQL tests assert that it stays `PENDING` with no new debt. An edit the joiner's own payment cannot pay back is refused inside its transaction, before it commits, so it writes no debt.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6256 proves the payment and checks it before sending. #6208 reserves against that receipt. #5994's hold-back remains separate from the debt. #5988 and #5363 keep the same ledger and Xero mirror rules. #5799's reopened debt keeps its original intent. #5385's alert claim, #5175's transaction budget, #4901's bank close and #4820's refund recording are unchanged. No change to the outbox or lock order.
  - Open merge refs inspected: #6238 handles held bank refunds separately from organiser card appeals. #6258 still reads `organiserChildCancelBasis` before accounting for dispute losses. #6257, #6259, #6261 and #6262 do not change these refund writers. ALP-1454 changes when a group can pay again, not which payment funded a place.
  - `member-money-group-refunds.realdb.test.ts` covers this release only. During a rolling deployment an approval or an edit served by the older release can still take money from the later payment. This change does not repair earlier approvals.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

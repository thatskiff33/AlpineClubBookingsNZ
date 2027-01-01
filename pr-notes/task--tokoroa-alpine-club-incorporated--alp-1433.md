<!-- ALP-1433: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no new writer, key, order or transaction (`INV-LOCK-001`, `INV-LOCK-002`), so no new site to register (`INV-LOCK-003`). The appeal approval and the joiner's cancel keep the global `lock(1)` and the Payment row, in the order they take them today. What changes is which card payment they then read.
- Immutable pre-lock key source and mutable under-lock re-read: the key is the constant global one. A refund row's payment intent is frozen when the debt is written. The approval and the cancel read the joiner's oldest debt, the settlement and its receipts under `lock(1)`. The member's form, the officers' list and the booking page read the same function with no lock, as advice, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The approval still claims the request with its status-guarded `updateMany` and reserves the debt in that transaction. A request over the cap is refused with a 409 before the claim, and the PostgreSQL tests assert that it stays `PENDING` with no new debt.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files, from history, are #6256, #6208, #5994, #5988, #5799, #5385, #5363, #5175, #4901 and #4820. #6256 (ALP-1424) owns the proof this reuses and the check before a send, both unchanged. #6208 (ALP-986) owns the reservation, which now receives the joiner's own payment. The other eight were listed from history and their diffs not re-read. Open pull requests were not listed, because this sandbox has no GitHub access; ALP-1454 is the known related task, and whichever merges second re-runs the other's tests. An older release running beside this one sizes an appeal as it does today. Proven in `member-money-group-refunds.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: None. No writer, lock key or order changes; `src/lib/auth.ts` changes only inside its `declare module "next-auth"` block, and compiles to the same JavaScript as on `main`.
- Immutable pre-lock key source and mutable under-lock re-read: No lock or database read changes (`INV-LOCK-001`, `INV-LOCK-002`).
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect changes, and no lock site is added to register (`INV-LOCK-003`).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged PRs on `src/lib/auth.ts` and `src/types/next-auth.d.ts` are #5787, #5770, #5585, #5654, #5582, #5286, #5300, #5114, #5056 and #5022. Their locks, transactions and state changes are untouched because the compiled JavaScript is identical. No other open PR changed either file on 27 Dec 2026.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

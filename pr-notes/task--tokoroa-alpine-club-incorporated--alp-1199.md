## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: No writer changed. The only change to the auth contract is in the TypeScript declarations.
- Immutable pre-lock key source and mutable under-lock re-read: No lock or database read changed.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or side effect changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No counterpart writer affected. TypeScript erases the declarations, and the census checks their ownership.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

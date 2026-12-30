## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: none changed. No transaction, lock, key, order or guarded transition is added, moved or removed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The one new read runs in the census's `withReadOnlySnapshot`, which PostgreSQL holds READ ONLY, and takes no lock.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged; the credit doors still read their lots under `lockMemberCreditLedger`.
- Status-guarded claim and proof that a lost claim runs no side effect: no claim is added or changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files are #6152, #6179, #6136, #6112, #6116, #6109, #6103, #6049, #6027 and #6004. None conflicts, because this change posts nothing and locks nothing. `member-money-credit-writers.realdb.test.ts` runs its lock and race cases unchanged and ends each with the new report.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

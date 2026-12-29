## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: School approval keeps global `lock(1)` then `acquireLodgeCapacityLock`, then locks the school's teacher rows by id before inserting the mapped contact. No new advisory key or site (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003). Member merge keeps its existing order and no global key.
- Immutable pre-lock key source and mutable under-lock re-read: The booking lodge is unchanged. The resolved organisation id scopes `SELECT 1 ... FOR UPDATE`; a separate Prisma read sees any teacher moved to the selected member during the wait.
- Status-guarded claim and proof that a lost claim runs no side effect: The request status and version claim and held booking claim still precede contact writes. A lost claim aborts before those writes. A missing contact rolls the transaction back before mail or invoice dispatch.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open merge refs #6152, #6153, #6185, #6186, #6187, #6188 did not touch these writers. Last ten on approval, contact, merge and test files: #6184, #6176, #6154, #6092, #6085, #6082, #6078, #6061, #5956, #5927. Merge's family and lodge locks, booking claims, audits and outbox work are unchanged. `resolveKeyedCollisions` takes the teacher row before the survivor key, now matched by approval. `member-merge-late-key-races.realdb.test.ts` exercises both orders, the existing contact fast path, duplicate suppression and deletion (INV-LIFE-065).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

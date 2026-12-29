<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1299`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock key is added, removed or reordered (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The four settings writers (Xero receipt and health, dietary clear-up, default finance categories, configuration import) take the locks they took before: only the import takes any, its own import key and its categories' keys. The school approval still adds its mapped contact under global `lock(1)`, then the lodge key. Member merge keeps its order and still takes no `lock(1)`; only the error it raises for a broken unique key changes, both in the main move and where the duplicate's joining-fee invoice link moves later, under the Member rows.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. No key source or re-read under a lock moves.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim changes. An insert that finds the row already there writes nothing. A merge that meets a late key rolls back whole and is audited as refused; `member-merge-late-key-races.realdb.test.ts` checks that nothing is saved and that the merge works when run again.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on `member-merge.ts` and `school-booking-request.ts`: #6154, #6092, #6085, #6082, #6061, #5956, #5927, #5801, #5809, #5788. Last ten on the settings files: #5716, #5547, #5322, #5440, #5416, #5066, #5286, #5143, #5175, #5112. #6154 set the pattern used here (`ensureFamilyGroupMember`, used as it stands and not edited). Open work kept clear of: #6155 (`xero-applied-credit-allocation.ts`) and #6152 (`payment-reconciliation.ts`), neither file edited. Counterpart merge suites run on PostgreSQL: `member-merge-loser-officer-races`, `member-merge-moved-row-races`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

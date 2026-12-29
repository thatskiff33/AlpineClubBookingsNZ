<!-- This pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1274`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The guest-removal door still takes `lock(1)`, then the lodge key, then the owner's credit-ledger key (`INV-LOCK-001`, `INV-LOCK-002`). No key, site or order is added, so nothing new is registered (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: None changed. Who may choose a refund or credit is worked out from the booking the door already re-reads under its locks; no read is added.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed. The existing refusal is thrown inside the removal's transaction, so everything in it rolls back; the real-database test compares the rows before and after.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6148, #5927, #5788, #5774, #5768, #5650, #5572, #5571, #5555 and #5515 last changed this service and its tests, all merged before this branch. Their lock order, cash sizing, hand-back and hosting work is untouched. The counterpart doors (batch edit, date change) already admit only the owner or an officer.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

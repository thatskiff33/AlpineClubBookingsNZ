<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1130`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The one line of behaviour that changes is a read made after the school approval has committed, with no lock held. The approval keeps its tier (`INV-LOCK-001`), its global -> lodge -> member order and per-lodge key (`INV-LOCK-002`) and its registered site (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged; no line inside the transaction is edited.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The manual-invoice email and the audits still run only for the call whose conversion committed; an approval pressed again is still refused, or replays without them.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6082, #5927, #5788, #5783, #5555, #5457, #5428, #5175, #5114 and #4724 are the last ten merges on `src/lib/school-booking-request.ts`, and #6078 changed its tests; none is contradicted, because no transaction, state change or outbox step moves. #6078 made the member-guest notices after this commit safe to fail; this does the same for the remaining read. Tests: `school-booking-request`, `advisory-lock-guard`, `advisory-lock-isolation-census`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

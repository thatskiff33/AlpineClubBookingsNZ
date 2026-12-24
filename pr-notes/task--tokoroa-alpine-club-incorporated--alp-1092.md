<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1092`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The officer copy still writes through `createDraftBooking`, and the create route's three writers are untouched: their transactions, tier (`INV-LOCK-001`), global -> lodge -> member order and per-lodge key (`INV-LOCK-002`) and registered sites (`INV-LOCK-003`) stay as they are. The member-guest notice, the copy's audit write and the drain's log line all run after the commit, with no lock held.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The copy reads the club's year-end a few steps earlier, still before the create's transaction; no lock key or locked read moves. The refusals now worded for a copy are thrown by the create before it commits, as they were.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is added, moved or removed. The copy's audit row now goes in before the member-guest notice instead of after it, so a failed notice cannot lose it. Both already ran after the commit.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6043, #6034, #5970, #5927, #5872, #5794, #5547, #5555, #5496 and #5531 are the last ten merges on these files; none is contradicted, because no transaction, state change or outbox step moves. #6043 put the create route's notice inside one `try`; this moves that step to `booking-create-notices.ts`, and its tests still cover all three create paths. Branches open on 25 Dec 2026: #6045, #6047 and #6049; none touches this code, and #6047 also edits `docs/END_TO_END_TEST_MATRIX.md`. Tests: `create-transaction-contention`, `member-guest-add-call-sites`, `admin-booking-copy`, `adult-member-hosting-coverage-drain-claims`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

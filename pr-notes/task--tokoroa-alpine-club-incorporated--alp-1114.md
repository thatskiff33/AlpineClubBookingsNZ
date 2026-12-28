<!-- This pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1114`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The booking routes that write are touched only where they build the reply, after the transaction has committed, and in which module they import the response functions from. No lock, key, tier or order is added, moved or removed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected).
- Immutable pre-lock key source and mutable under-lock re-read: None changed: nothing new is read before or under a lock. `GET /api/bookings/drafts` takes no lock and now uses the existing `listMemberDraftSummaries` read for every caller. The change-request and refund-request reads, and the row each of their creates returns, name fewer columns; what is written is unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed: no status transition or side effect is touched.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6148, #6134, #6109, #6086, #6082, #6078, #6061, #6051, #6049, #6048, #6043 and #6042 last changed these routes, all merged before this branch. #6061's repeated-press reply (`SavedBookingReply`, `INV-PAY-182`) is reused as the reply for a first save and is unchanged. #6130, #6123, #6114, #6109, #6049, #5930, #5887, #5829, #5809 and #5794 last changed the change-request, refund-request and waitlist-confirm code; their locks, claims and side effects are untouched. `advisory-lock-guard.test.ts` and `post-commit-send-census.test.ts` pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

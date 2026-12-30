<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1364`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The board's read-only answer gains one computed field, and the waiting list reads it. No query, write or lock changes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A for writers. #6211 (ALP-1354) added `splitBookingParties`, which this reads and does not change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence, each run against `bed-allocation-linked-party-badges.test.tsx` and then restored to green (3 of 3):

- Code before the fix: the joiner and the organiser were both badged; 2 of 3 failed.
- `splitHalf` set from `parentBookingId` instead of the party rule: the joiner was badged; 2 of 3 failed.
- Owner and Group Trip checks removed from `splitBookingParties`: the joiner and the organiser were badged; 2 of 3 failed.
- `splitHalf` always null: the split pair lost its badges; 2 of 3 failed.

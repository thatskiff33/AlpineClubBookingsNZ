<!-- ALP-1244: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1244`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Nothing here writes to the database. The member booking page forgets nights chosen for dates that were replaced, before it asks for a price or a booking. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. The create still works out the stay and checks capacity under the lodge lock as before.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the member booking page are #6150, #6147, #6144, #6137, #6108, #6105, #6099, #6094, #6080 and #6061. #6144 (the same dates keep each guest's own dates and nights) is the one this builds on, and its tests are unchanged and pass. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- ALP-1213: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1213`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). One GET route now counts its calls through the existing `applyRateLimit`, as the month read beside it does. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. The free-bed count is still advisory, read without a lock as before.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The create still takes the lodge lock and checks capacity again.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the availability routes, both booking screens and the limiter table are #6126, #6108, #6107, #6105, #6099, #6095, #6094, #6087, #6080 and #6061. Three matter here: #6126 and #6107 (which stay checks are answered, and staying on the dates when one is refused) and #6099 (a late answer does not reach a newer stay); their tests stay green. No counterpart writer changes
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

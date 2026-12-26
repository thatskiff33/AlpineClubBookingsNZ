<!-- ALP-1184: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1184`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Nothing here writes. One page stays on a step it used to leave, and one GET route changes who it answers. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. The free-bed count is still advisory, read without a lock as before.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The create still takes the lodge lock and checks capacity again.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the booking desk page and the availability routes are #6105, #6099, #6095, #6087, #6080, #6061, #6034, #5586, #5453 and #5430. Two matter here: #6087 (a late answer stays off the next booking) keeps its page tests, with one added for a late refusal, and #6105 is already in this branch's base. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- ALP-1187: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1187`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Nothing here writes. One GET route changes who it answers, and the rule it shares with a second GET route moves to one module. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. Both reads are advisory, read without a lock as before.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The create still takes the lodge lock, checks capacity and applies the member's own lodge restriction.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the booking desk page, the availability routes and the lodge access module are #6107, #6105, #6099, #6095, #6087, #6080, #6061, #6034, #5586 and #5453. #6107 gave the stay check this exemption; its test cases now run against both routes. All ten are in this branch's base. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

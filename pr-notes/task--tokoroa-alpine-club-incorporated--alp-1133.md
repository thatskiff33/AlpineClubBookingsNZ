<!-- ALP-1133: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1133`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what the member booking page and the booking desk show changes. No server file is edited, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the wizard, the booking desk page and their shared price hook are #6099, #6095, #6094, #6087, #6080, #6061, #6043, #6034, #5586 and #5428. #6080 added the desk's note and the shared price hook, and #6099 made that hook drop late prices for both pages; the hook is not edited here, and both PRs' page tests pass, with one assertion added to the desk's guest-edit test. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

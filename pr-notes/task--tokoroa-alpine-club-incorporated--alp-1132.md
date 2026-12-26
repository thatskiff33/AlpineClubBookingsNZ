<!-- ALP-1132: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1132`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what two pages do in the browser with the answers they get changes. No server file is edited, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The key a repeated press sends is kept as ALP-1093 built it (`INV-PAY-182`).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the wizard, the booking desk page and their shared price hook are #6095, #6094, #6087, #6080, #6061, #6043, #6034, #5586, #5428 and #5148. #6080 (the shared price hook), #6087 (late answers on the desk) and #6095 (the desk's two questions) are the ones this touches: the desk's rule moves into the shared hook, and their page tests pass unchanged. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

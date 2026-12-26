<!-- ALP-1134: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1134`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what one page does in the browser with the answers it gets changes. No server file is edited, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The key a repeated Confirm sends is kept as ALP-1093 built it (`INV-PAY-182`), and page tests cover a repeat after an answer that landed late.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the booking desk page are #6080, #6061, #6034, #5586, #5187, #5146, #5107, #5100, #5086 and #5015. #6061 (one key per press) and #6080 (a change drops the quote) are the two this touches: the key rule and its server side are unchanged, and the quote's own sequence is what decides whether an answer is late. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

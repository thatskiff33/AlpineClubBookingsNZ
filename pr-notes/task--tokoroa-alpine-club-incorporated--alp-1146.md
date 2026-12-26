<!-- ALP-1146: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1146`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what one page sends and shows in the browser changes. No server file is edited, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The key a repeated Confirm sends is kept as ALP-1093 built it (`INV-PAY-182`): neither answer is part of what the key stands for, so a press sent again with an answer keeps its key, and page tests cover it.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the booking desk page and the non-member contact form are #6087, #6080, #6061, #6041, #6034, #5586, #5530, #5187, #5146 and #5107. Three matter here: #6061 (one key per press) is unchanged, #6080 (a change drops the quote) is where the answers are now dropped too, and #6087 (a late answer stays off the next booking) keeps its page tests. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

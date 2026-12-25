<!-- ALP-1112: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1112`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what two pages hold and show in the browser changes. No server file is edited, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. `src/lib/booking-create.ts` still prices the party and works out the promo codes itself, inside its own transaction.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. The key a repeated Confirm sends is kept as ALP-1093 built it (`INV-PAY-182`), and a desk page test covers a repeat after the guests change.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the two pages and the promo code list are #6061, #6043, #6034, #5586, #5570, #5428, #5274, #5187, #5148 and #5107. #6061 (one key per press) is the one this touches: the key rule and its server side are unchanged. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1016`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. No writer changed: `src/lib/payment-status-display.ts` is on a sensitive path by name, but the change only adds two wording fields read synchronously by two display components; no lock, transaction, write or query is added or moved.
- Immutable pre-lock key source and mutable under-lock re-read: None, no lock taken or changed.
- Status-guarded claim and proof that a lost claim runs no side effect: None, no claim or side effect; display only.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5902 (ALP-1009, introduced `refundMethodWording`) and #5908 (ALP-1010, kept-credit line on the same card), both merged and display only; this branch merges both and leaves their writers untouched.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

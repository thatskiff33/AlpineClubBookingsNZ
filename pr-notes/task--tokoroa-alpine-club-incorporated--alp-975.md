<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-975`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. Only the in-memory comparator changes, from `localeCompare` to `compareOrdinal`. The one lock order it touches, `central-lodge-link.ts` (row locks taken in lodge-id order), sorts cuids, which both comparators order identically, so the acquisition order is the same.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged; no key source or re-read moves.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is added or reordered.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5690 (the last census change). Digests a confirm re-derives (bed move and removal, Xero contact seeding) order cuids, which sort the same under both comparators, so a preview taken before deploy still confirms after it. Named suites for bed allocation, Xero, card refund and config transfer pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

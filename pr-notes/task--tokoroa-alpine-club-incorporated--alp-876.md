<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-876`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation
None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settings save (Xero account mappings, Xero item-code mappings), no advisory lock, unchanged. The change is client-side only: a refresh pressed while editing makes two reads (chart of accounts, items) and no write, and a save sends the same bodies to the same routes in the same order.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5752 (the shared section hook this builds on) and #5750 (#5735, the dirty gate this keeps) are the last merged PRs on this form; neither route is touched. Open PRs, as checked by the lane: #5760 (credit-release sweep), #5738 (hand-back Dismiss), #5765 (Xero inbound, #3911), #5766 (ledger M5a) and #5651 (bounce mailboxes); none touches `src/app/(admin)/admin/finance/xero/_components` or `src/hooks/use-section-edit-state.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

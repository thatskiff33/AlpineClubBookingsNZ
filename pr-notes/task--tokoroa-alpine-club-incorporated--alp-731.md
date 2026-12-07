<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-731`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation
None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Xero contact-group membership sync (`syncManagedXeroContactGroupForMember`), no advisory lock, unchanged: it runs after the business change commits, reads the contact once, and writes through `callXeroApi` outside any transaction, now with up to two adds (one per grouping axis, each with its own idempotency key carrying the ledger operation id). New officer config writers (`saveXeroCategoryGroup` upsert/deleteMany on `XeroSubscriptionCategoryGroup`; the category delete reads the mapping inside its existing transaction) take no lock (INV-LOCK-001: club configuration, no money, no capacity).
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock. The one-group-one-axis check is read-then-write; a concurrent rule and category save to the same group can both land, which INV-INT-049 states, and `planMemberGroupingAxes` never removes a group either axis keeps (INV-INT-050).
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition. The bulk re-sync's existing `startedAt` claim on the dry run is unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last merged on these files are #5259 (grouping context and year-end once per run; kept: inactive grouping still never resolves the year-end), #5407 and #5248 (bulk seasonal save step, reused unchanged). With no category mapped the ledger payload, idempotency key, rules fingerprint and planned digest are byte-identical (pinned in `xero-category-groups-sync.test.ts` and the existing `xero-member-grouping-resync.test.ts` digests). No open PR seen in the fetched remote branches touches these files.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

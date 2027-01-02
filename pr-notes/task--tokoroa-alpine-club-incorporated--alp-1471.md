<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1471`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The refund export-manifest recorder (`writeRefundExportManifest`), in its own short transaction. It takes no lock and none is added (`INV-LOCK-001`: a manifest changes no booking status, capacity or settlement money; `INV-LOCK-002` order and `INV-LOCK-003` register unchanged).
- Immutable pre-lock key source and mutable under-lock re-read: No lock key. The cover check reads live cover in the transaction that writes the manifest, and now leaves out cover whose manifest is released.
- Status-guarded claim and proof that a lost claim runs no side effect: The unique coverage key per generation is the exclusion, unchanged. A note that loses it rolls back, retries once and records `ALREADY_COVERED`; the #5553 race in `refund-note-manifest-race.realdb.test.ts` passes unchanged. The deferred `member_money_require_export_generation` refuses a generation whose predecessor is not released.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on `refund-note-manifest.ts`, `modification-credit-note-manifest.ts` and `store.ts`, read from `main`'s first-parent history: #6232 #6208 #5788 #5766 #5746 #5744 #5715 #5537 #5365 #5460 #5273 #5186. Counterparts: the edit note's check and `readLiveInvoiceCoverage` send the same query as before, now from the shared `LIVE_COVER_MANIFEST`. The only release writer, `releaseCombinedGroupInvoiceManifest`, never releases a refund role, so no stored row is read differently today.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red, then put back:
  - the condition taken out of the refund check: 1 red in `refund-note-released-cover.test.ts`, 1 red in `refund-note-export-manifest.test.ts`, 1 red on PostgreSQL in `refund-note-manifest-race.realdb.test.ts`
  - the shared condition emptied: 1 red in `refund-note-released-cover.test.ts`, 1 red in `member-money-modification-credit-note-plan.test.ts`
- One existing expectation changed: `refund-note-export-manifest.test.ts` pins the check's exact `where`, so it gains the new condition. Every other existing manifest test is unchanged.

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1331`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One lock-free writer is removed and none is added or changed. `xero:applied-credit-account-note-link-repair` switched off reviewed `XeroObjectLink` rows and then recounted the payment through `repairRefundedPaymentBusinessState`; it took no advisory lock, so no key family, tier or acquisition order changes (INV-LOCK-001, INV-LOCK-002), and its section in `docs/CONCURRENCY_AND_LOCKING.md` is removed with it (INV-LOCK-003). The other tool, `payments:audit-organiser-child-refunds`, was read-only and took no lock.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged: no remaining locked section is edited. The only edits to files under `src/lib` outside tests are the two deletions and two comments.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: no claim is added, removed or reworded. The repair's own status-guarded switch-off went with it, and no other code called it.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the locking guide, the only concurrency file edited: #6195, #6188, #6189, #6187, #6184, #6155, #6180, #6177, #6175, #6168. Each edits a section other than the one removed; #6155 also touches `xero-operation-outbox.ts`, which this change does not edit. Open pull requests could not be listed from this sandbox (the forge tool returns issues only), so the unmerged `task/` branches on the read-only remote were read instead: `alp-1203`, `alp-1257` and `alp-1269` edit other sections of the locking guide, `alp-1161` does not edit it, and none names either tool. Counterpart writers that stay: the inbound recount (`src/lib/xero-inbound/credit-note-repairs.ts`) and the account-credit note queue (`src/lib/xero-operation-outbox.ts`), both exercised on real PostgreSQL by `xero-account-credit-note-stamp.realdb.test.ts`; the organiser refund executor by `organiser-child-refund.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

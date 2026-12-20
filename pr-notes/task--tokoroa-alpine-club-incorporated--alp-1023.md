<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1023`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The diff is one doc comment on `inlineCardRefundFailure` in `src/lib/pre-persisted-refund-settle.ts`; no writer, advisory-lock key, acquisition order or transaction is added, removed or moved (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` unaffected). The settle's closes stay one guarded single-row `updateMany` each, outside any advisory lock (the capacity race's inside the short transaction that also records its REFUNDED event), as #5918 left them.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Each row's key is still built by its door's own builder (`SETTLED_PRE_PERSISTED_DOORS`), and the close still re-checks the row's plan and status in its own `WHERE`.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. No claim, status transition or side effect is touched; the duplicate capture's event still runs only when its close moved the row (`settled.closed === true`), and the capacity race's REFUNDED event still commits with its close.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged on the settle, its two `payment-reconciliation.ts` doors, the sender and the refusal re-plan: #5918 (ALP-1012, moved these two doors onto the shared settle), #5906 (ALP-1006, the shared settle), #5905, #5887, #5858, #5788, #5650, #5545, #5574, #5549. #5926 (ALP-975) is the newest money merge under this branch and touches none of these files. Unmerged branches on the remote, read 20 Dec 2026: none changes `pre-persisted-refund-settle.ts`; ALP-968 changes `payment-reconciliation.ts` outside both refund doors, and the superseded ALP-921 task branch changes `refused-card-refund-retry.ts` (its rebuilt lane merged as #5887). A comment cannot conflict with either at run time. Counterpart writers (the recovery runner, `keepRefusedPrePersistedRefundOwed`, `closeDoorRow`) and their tests are unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

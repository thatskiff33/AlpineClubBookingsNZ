<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-683`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Global-cohort money/status decision. The inbound refunded-total recount (`repairRefundedPaymentBusinessState`), only when a bank-transfer payment's refunded total falls to nothing with no proof of capture (organiser-settled joiner, or no payment records), decides it in `decideUnprovenUnrefund`: global `pg_advisory_xact_lock(1)` then the `Payment` row (`lockPaymentForRefundedTotal`), the order every lock(1) holder that writes a `Payment` takes (`INV-LOCK-001`, `INV-LOCK-002`). No new key. Site registered as `decideUnprovenUnrefund#1` and its order pinned in `advisory-lock-guard.test.ts` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The key is the payment id, read before the lock and immutable. Under the locks it re-reads the synced note's own rows on the payment (#4288), the payment as the recount read it (status, totals, `updatedAt`), its booking's `organiserSettled` and parent link, the capture rule (`unrefundedStatus`, its transaction rows) and the organiser's combined `GroupBookingSettlement` status.
- Status-guarded claim and proof that a lost claim runs no side effect: One `updateMany` where the row equals the row as read. A changed row, a changed capture answer or a lost write returns "lost" with no alert; the recount's existing single retry decides again from scratch. The alert is returned and only after the commit recorded (a deduplicated critical `xero` audit row, one per payment, note and reason) and emailed. Proved by `voided-note-unproven-unrefund.realdb.test.ts` (settlement handed back, settlement settled, receipt recorded and payment failed while the decision waits on lock(1)) and the "claim fence" cases in `xero-credit-note-repairs.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Built on #4449 (PR #5647 and its allocation-write lock order) and #4444 (card cap in `decideXeroRefundedColumns`), both merged; #3979 (PR #4094, the un-refund rule this extends). Counterparts: group settle, reaper release, group hand-back, cancel and capture take lock(1) first; the allocation write and card-refund writer take the Payment row alone and are seen through the claim. The allocation write (`retire-unlisted-credit-note-allocations.ts`) now writes the figure and leaves the status for such payments, and a removal that does so hands the payment to the recount even on a live reading; pinned in its tests. Open PRs were not listable from this sandbox (no GitHub access); the lane checks them before the PR goes ready.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

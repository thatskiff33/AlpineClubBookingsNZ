<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-977`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One insert (an admin-only `BookingEvent` marker) joins two existing writers of a bank transfer's refunded total, after their claim. `decideBankTransferRefundedTotal` already held the `Payment` row (`lockPaymentForRefundedTotal`). The inbound recount (`repairRefundedPaymentBusinessState`) now takes that same row when it lowers a bank-transfer total for a note the payment does not hold as its own; it was one autocommit `updateMany` before. No advisory tier (`INV-LOCK-001`: no counterpart needs excluding beyond the row); nothing is locked after the row, so no order changes (`INV-LOCK-002`); no `lock(1)` site is added, so the registry gains no entry (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The payment id. The allocation path re-reads the payment under the row as before. The recount claims the row exactly as it read it (status, both totals, `updatedAt`). The booking's status, price, amount owed and open hand-backs are read inside the transaction, under the row but not under `lock(1)`: an edit committing beside it can leave the alert quoting the price before that edit. The alert moves no money.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged claims. The allocation path throws on a lost claim and the recount returns "lost", both before the marker is written; `retire-unlisted-credit-note-allocations.test.ts` and `xero-credit-note-repairs.test.ts` pin that, each with a mutation check. The marker's alert keeps the cron's existing claim (`retryCashSettlementAlerts`).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No pull request is open (read 23 Dec 2026). Last ten merged on the changed production files: #5828, #5801, #5765, #5714, #5647, #5646, #5609, #5544, #5532, #5465. The ones that matter here: #5532 (#5251, the note's status write takes the `Payment` row and decides through `decideBankTransferRefundedTotal`; its order is unchanged), #5714 (one floor alert per payment per sync; the marker is separate and is written only when a total falls), #5544, #5765, #5801 and #5828 (which notes a recount counts; unchanged). Counterparts driven on real PostgreSQL in `kept-settle-queued-cancel.realdb.test.ts`: a void before and during a kept settle, and a real cancel after it. No schema change. During a deploy overlap or after a rollback, old code does not know the marker's new reason, so it could read one as an ordinary cancellation event or word its alert as a settle's; every earlier `SETTLEMENT_MARKERS` addition (such as `ib_kept_settle_floor_alert`, #5289) had the same window.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. No email is sent inside one either; the inbound cron sends it later.

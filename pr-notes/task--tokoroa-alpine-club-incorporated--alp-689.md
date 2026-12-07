<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-689`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None — built to #5069's scope. The read-only wrappers live in a sibling module, `src/lib/stripe-balance-read.ts`, rather than in `src/lib/stripe.ts` (which is at its line budget), so the payment and refund requests in `src/lib/stripe.ts` are untouched by construction.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new lock-free writer, the payments cron's `stripe-balance-evidence` sweep (`syncStripeBalanceEvidence`, also `member-money:stripe-evidence --since`). INV-LOCK-001: it reads or writes no booking lifecycle, settlement money, capacity or member-night state, so no `lock(1)`, lodge or member key. INV-LOCK-002: no key, so no order; no advisory key added. INV-LOCK-003: no new row-lock statement; registered in docs/CONCURRENCY_AND_LOCKING.md ("Stripe balance evidence and the clearing report"). The clearing report writes nothing: one READ ONLY RepeatableRead snapshot.
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. Evidence rows are keyed by Stripe's immutable balance-transaction id (primary key); payout heads by Stripe's payout id. The payout status is re-checked in the write itself (`updateMany` where id and the status the sweep read).
- Status-guarded claim and proof that a lost claim runs no side effect: Evidence is insert-only via `createMany({ skipDuplicates: true })`, so two racing sweeps store one row. A payout head moves status only by `updateMany({ where: { id, status: <read> } })`; a claim another sweep already won matches nothing and nothing else follows it. Evidence rows are never locked (no UPDATE grant). Proven on PostgreSQL by `stripe-balance-evidence-sync.realdb.test.ts` (ingested twice gives one row, racing sweeps insert once, a stale status loses its claim) and `stripe-clearing-report.realdb.test.ts` (table hashes unchanged, a concurrent insert unseen).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5014 (shipped both tables and grants; this PR only adds rows); #4911 (StripeDispute, read by id only; `STRIPE_WEBHOOK_EVENT_TYPES` unchanged, `stripe-webhook-events.test.ts` re-run); #5738/#5355 (hand-back dismiss, shares the key-prefix helper in `member-money/internal/keys.ts`, `member-money-hand-backs` unaffected); #5763, #5762, #5746, #5761, #5759, #5754, #5758, #5744, #5750 touch no Stripe evidence writer. `advisory-lock-guard.test.ts` passes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

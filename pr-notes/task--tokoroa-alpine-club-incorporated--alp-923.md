<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-923`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved Sekreton ALP-923 plan. Engineering refinements inside it, none material:
  - The repoint's choice of note is one shared helper, `newestLiveCanonicalRefundNoteId` (`xero-refund-note-adoption.ts`), which the funnel's pointer release after a void now calls too (Opus review finding 1, INV-SSOT). It excludes the notes `neverCanonicalRefundNoteIds` names, the same set `adoptCanonicalRefundNote` refuses (lane fix round, 16 Dec 2026), so the choice and the gate read one set and cannot disagree. No behaviour changes: `XeroObjectLink`'s unique key allows at most one refund-note link per note for a payment, so judging per link and per note give the same answer on a real database. The agreement is now structural rather than coincidental (lane fix after the Opus re-read, 16 Dec 2026).
  - The new race file is also listed in `scripts/ci/kept-change-realdb.sh`, so Sekreton's own realdb gate runs it, as #5310's proof is.
  - The operator runbook (`docs/xero/ARCHITECTURE.md`, "Repairing Stripe refund-note links (#2901)") gains one sentence on the lock.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the #2901 Stripe refund-note link repair's apply (`applyStripeRefundNoteLinkRepairs`), a writer of refund-note links and of `Payment.xeroRefundCreditNoteId`. Each payment's transaction now takes its Payment row first (`lockPaymentForRefundedTotal`, FOR NO KEY UPDATE, `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`), then re-reads and re-plans, then claims links, then repoints through `adoptCanonicalRefundNote`: Payment then link, the order of the create's record, an explicit void (#4200) and the adopters (INV-LOCK-002). One payment per transaction, so one row. No advisory key (INV-LOCK-001); the statement is the existing helper, so the Tier-2 registry and row-lock inventory are unchanged (INV-LOCK-003). Audit at source: no writer waits on Payment while holding one of the payment's refund-note links (the #4161 heal is NOWAIT, kept voids SKIP LOCKED, every other writer Payment-first).
- Immutable pre-lock key source and mutable under-lock re-read: key is the reviewed payment id; under the row the payment, its links and the still-executable-operation guard are re-read and the plan rebuilt; the repoint's note is chosen and judged (`mayRecordAsCanonicalRefundNote`) under the row.
- Status-guarded claim and proof that a lost claim runs no side effect: link claims are status-guarded `updateMany` whose counts must equal the plan (unchanged); a refused adoption writes null, never the deactivated note. Proof: `xero-refund-note-link-repair-void-race.realdb.test.ts` (void first: pointer named the voided note on main, null after; repair first: the waiting void releases the pointer; per-refund note passed over), plus unit cases that fail on main.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5831 (ALP-917, the adopters under the row this reuses), #5310 and #4279 (the adoption rule and the lost-claim proof, re-run green), #4200 (explicit void order), #4161 heal. Counterpart suites re-run green on real PostgreSQL: `xero-refund-repair-lost-claim-void`, `xero-refund-note-void-lock-order`, `xero-shared-note-counted-once`, `bank-refund-void-follow-up`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

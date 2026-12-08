<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-746`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The postings ship behind a default-off `StripeProviderPostingSettings` row the approved plan did not name, so the job stays inert until the sandbox recordings exist and the owner settles the whole-payout question and the fee's tax treatment. Lane choice on the review of #5777; those questions are not owner decisions.
- R17 posts the whole paid payout as the lane's interim choice (8 Dec 2026). That is an open question for the owner and it gates turning the switch on. A payout is posted only from the instant frozen when the switch is first turned on; that instant does not move, so a later back-fill does not start posting older payouts. A payout after that instant can still contain money the journal never held. Not an owner decision. #5777
- The bank leg of a payout carries the payout's amount, not its net, so a fee Stripe charges on the payout itself is not money the bank received. Lane choice on the review of #5777, not an owner decision.
- The invariant is `INV-MONEY-056` because main's member-credit engine (#4517) already uses 054 and 055. #4517

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new lock-free cron writer, `stripe-provider-postings` (`postStripeProviderFacts`), posting R16 (FEE) and R17 (provider-fact TRANSFER) batches through `postMemberMoneyEvent`, each fact in its own short `prisma.$transaction`. INV-LOCK-001: no booking lifecycle, capacity, member-night, credit or settlement-money state and no revenue component, so no `lock(1)`, lodge or member key. INV-LOCK-002: no key, so no order; no advisory key added. INV-LOCK-003: no new row-lock statement; registered in docs/CONCURRENCY_AND_LOCKING.md ("Stripe balance evidence and the clearing report").
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. Each batch is keyed by Stripe's immutable balance-transaction id (`stripe-fee:<txn>`, `stripe-payout:<txn>`, `stripe-payout-return:<txn>`); effectiveAt is the transaction's own `stripeCreatedAt`, so a replay hashes alike. Preconditions (an R06/R12 before a fee, an R17 before its return, a PAID head) read committed, immutable events or the sweep's forward-only status.
- Status-guarded claim and proof that a lost claim runs no side effect: The unique `MemberMoneyEvent.eventKey` is the claim. An identical replay returns the posted batch with `replayed: true`. A racing run that loses the insert waits in `createMany` (`skipDuplicates`) and then replays the same way, so both runs can succeed and each counts the fact as posted only when `replayed` is false. Nothing else follows a lost claim (no provider call, no other write). Proven on PostgreSQL by `stripe-provider-postings.realdb.test.ts` (two sequential runs post once; two runs in `Promise.all` count one insert) and `stripe-clearing-report.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5767 (M8 PR 1b, the evidence sweep this reads; its CronJobRun record is untouched because the postings run as their own job); M4b #4791 (R06 `capture:` keys), M4c #4820 (R12 `refund:` keys and reversals), M4d #4998 (hand-backs, no clearing legs); #5766 (open, invariant ids only). The merge transfer (OFFICER_FACT source) is unaffected by the new TRANSFER shape guard; `member-money-journal-writer-census.test.ts` admits the new door.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

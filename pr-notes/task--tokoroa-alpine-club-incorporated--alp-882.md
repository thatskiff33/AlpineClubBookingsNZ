<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-882`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Lock-free serializable upsert of `StripeProviderPostingSettings.feeTaxTreatment` only (`saveStripeFeeTaxTreatment`). It never sets `enabled` and writes no journal line. While `enabled` is already true, saving `INPUT_GST` is refused unless the request confirms the previous colour has drained. The club tax writer stays lock-free and now counts input-GST legs on `stripe-fee:` events in a past range through `countStripeFeeInputGstDatedBetween` (one read, no journal write). The existing fee poster is unchanged in its locks: each fact still posts in its own short transaction with no advisory key, after the cron has read the chosen treatment and the GST schedule once. INV-LOCK-001: no booking, capacity, member-night, credit or settlement-money state. INV-LOCK-002: no key, so no order. INV-LOCK-003: no new row-lock statement; the save is registered beside the #4520 postings paragraph in docs/CONCURRENCY_AND_LOCKING.md. The fee-leg read is registered on the journal reader list.
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. The save re-reads `feeTaxTreatment` and `enabled` inside the serializable transaction and writes only when the treatment differs. Saving INPUT_GST while `enabled` is true is refused unless the request confirms the previous colour has drained. The cron reads the chosen treatment and the GST schedule once, before any fact transaction. Each fee is posted at its own instant: under INPUT_GST, a fee whose own date falls in an unregistered period keeps the tax on the fee. An unreadable GST schedule refuses that fee only; a payout and a payout return still post. Already-posted fees are excluded by the event-key anti-join and are not rewritten.
- Status-guarded claim and proof that a lost claim runs no side effect: The settings row has no status claim. A serialisation failure or unique collision answers 503 and writes nothing the loser keeps (`isSingletonUpsertContention`). The fee poster's claim remains the unique event key, as in #5777. Proven by `stripe-fee-tax-treatment.test.ts` and, for the posting, `stripe-provider-postings.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5777 / #4520 (the fee poster this follows; the switch still selects only `enabled` and `payoutsFrom`, so turning it on does not change the treatment). #5069 (the clearing report, which now shows the input-GST coding). The migration adds the column and the `INPUT_GST` account value and writes neither into a journal line. `member-money:stripe-postings --enable` refuses while the treatment is `INPUT_GST` unless `--previous-colour-drained` is passed, and saving `INPUT_GST` while the switch is already on is refused unless that save confirms the drain, because the previous release cannot read the new account value.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Single Source Of Truth

- The fee-tax rule is `src/lib/stripe-fee-tax-treatment.ts`: the treatment values, `stripeFeeTaxTreatmentOn` (input GST only for a fee dated in a GST-registered period), which account a component posts to, the FEE shape, and the clearing-report note. The Prisma enum matches those values. The plan builder, the fee poster and the report call that module.

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1445`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The membership check's choice of season invoice. No transaction, lock key, row lock or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`), and there is no new lock site to register (`INV-LOCK-003`). One plain read of voided charges is added, before any transaction opens, and only where an invoice on the contact was credited in full. With nothing left to link, the row is cleared by the existing `writeXeroDerivedSubscriptionState`, which takes the covering charges, then the row.
- Immutable pre-lock key source and mutable under-lock re-read: The read is keyed on the season row's own id and made after Xero's list. A released claim is never made active again, a voided charge stays voided and its saved lines never change, so a bill once found stays found. A release that lands just after the read is seen by the next check.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The clearing write keeps its guard that leaves a row marked paid by hand alone.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `xero-membership-sync.ts`: #6245, #6232, #6229, #6154, #5927, #5547, #5555, #5463, #5322, #5077. `subscription-cover-facts.ts` and `subscription-void-cover-settle.ts` have only #6245, whose filter for a voided Xero bill is now shared, with the same value. Counterparts are the void release and the billing confirm: both keep their locks, and `subscription-void-cover.realdb.test.ts` still passes its races between them on PostgreSQL 17. Old and new code can run side by side: no migration and no new stored value. The old version can still mark such a member paid until it stops; that member's own next check, or the after-deploy step, corrects it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

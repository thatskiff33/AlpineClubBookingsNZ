<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1396`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription money journal. One new global-key site, `applyChange` in `subscription-void-cover-settle.ts`, registered in `advisory-lock-guard.test.ts` (`INV-LOCK-003`). It takes `lock(1)` first, because it moves revenue (`INV-LOCK-001`), then the charge row through `lockSubscriptionCharges`, and no other advisory key or explicit row lock (`INV-LOCK-002`). Raising the officer's task moves no money and takes only the charge row. The task is closed in the clear's transaction, or in the billing confirm that replaces the charge, under the same charge row, by an `updateMany` that skips one already resolved. No key is added and no existing order changes. It runs after its caller's transaction commits, never inside one, with the lock(1) holders' transaction budget.
- Immutable pre-lock key source and mutable under-lock re-read: The charge id is chosen by a read outside the transaction. Under the locks the charge's status, claims, later claims, hand marks, payments, journal standing and candidate invoices are all read again, and judged against the Xero answers read before. An invoice linked since has no answer, so it reads as not known and cannot count as cover.
- Status-guarded claim and proof that a lost claim runs no side effect: The change is made only if it is still the one due under the locks. A repeat finds the charge already out, or already back, and posts nothing: the journal allows one reversal of each entry. After a clear commits, Xero is read once more and the debt is brought back if the cover went meanwhile.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `xero-membership-sync.ts`: #6232, #6229, #6154, #5927, #5547, #5555, #5463, #5322, #5077, #4443. On `xero-inbound/invoice.ts`: #6232, #6229, #6203, #6112, #6100, #6031, #5761, #5547, #5555, #5017. On `manual-subscription-payment.ts`: #6232, #3593, #3508, #3175, #3124, #2591, #2297, #1959. On `xero-primary-invoice-review-task.ts`: #6223, #6153, #6155, #6149, #6138, #6111, #6096, #5460, #4384, #4293. The other-invoice module has only #6229 and #6232, and the subscription journal only #6232. #6244, merged in on 1 Jan 2027, touches no file here but shared documents. #6239 and #6242, which the plan names, were not on `main` at the last fetch.
  Counterparts that take revenue back from the same charge (a re-bill, a close, a cancellation credit, an age-up credit) hold `lock(1)` already. A hand mark, a Xero payment and a member merge hold the charge row. `docs/CONCURRENCY_AND_LOCKING.md` has the section.
  `subscription-void-cover.realdb.test.ts` races three looks at once, a credit landing behind a held `lock(1)`, a re-bill and a hand mark, on PostgreSQL 17.
  Old and new code can run side by side: there is no migration, and the old version ignores the new cursor fields. Two stated limits, both only while the old version still serves, because it reads a debt that was cleared and then returned as still out of the books: it records no payment on that debt, and if it bills that member again the old debt is not taken out, so Sam owes $230, not $115. The census reports that as `REPLACED_CHARGE_STILL_OWED` and nothing clears it by itself. The officer collects only the newer bill and gives the charge to a developer (`docs/MAINTENANCE.md`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

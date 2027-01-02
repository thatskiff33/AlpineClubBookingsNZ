<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1462`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The membership check's not-invoiced, not-required and link writes, and its void release, each also write `MemberSubscription.uncountedXeroInvoices`. No lock key, row lock or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`), and there is no new lock site to register (`INV-LOCK-003`). The release's extra write comes after the charge rows and the season row it already takes, in the same transaction. The billing confirm and refresh read the column inside the season key they already hold. They also read, without locking, the last check's `XeroSyncOperation` record of a billed member with no season row; it only decides who is named as not checked, which is not in the token.
- Immutable pre-lock key source and mutable under-lock re-read: The list is worked out before any transaction opens, from the invoices Xero has just listed. Each write is keyed on the member and season. The confirm rebuilds its preview under the season key, and the warning is in the confirmation token, so a list saved before that read refuses a preview made without it.
- Status-guarded claim and proof that a lost claim runs no side effect: The not-invoiced write keeps its guard that leaves a row marked paid by hand alone. The release's extra write matches only a not-invoiced row with no invoice and no mark by hand, and never adds a row. `subscription-void-cover.realdb.test.ts` proves a mark that lands mid-check is kept, with its list.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merges on `xero-membership-sync.ts`: #6257, #6245, #6232, #6229, #6154, #5927, #5547, #5555, #5463, #5322 (neither #6267 nor #6238, merged on 2 January 2027, touches either file). On `membership-subscription-billing.ts`: #6232, #6229, #6201, #6195, #6175, #5927, #5632, #5547, #5555, #5463. Counterparts are the billing confirm, the manual mark, the invoice worker and a contact flush: none writes the column, and a flush removes it with its row. Old and new code can run side by side: one nullable column the old release never names, so at worst a list is out of date until that member's next check.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

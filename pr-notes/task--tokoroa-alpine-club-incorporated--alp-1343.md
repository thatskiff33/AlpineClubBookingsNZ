<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1343`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription billing. No advisory key is added, moved or reordered (`INV-LOCK-001`), and neither changed transaction takes one. One row-lock site is added and registered (`INV-LOCK-003`): `recordOtherLiveInvoices` locks the season rows a charge covers, `ORDER BY "id" FOR NO KEY UPDATE`, inside the invoice worker's save and the membership check's link.
  Order (`INV-LOCK-002`): charge (the worker's existing claim), season rows, `XeroObjectLink` rows, then the new `XeroSyncOperation` row. The check holds no charge row and starts at the season row. Both then update the rows they have just locked, as before.
- Immutable pre-lock key source and mutable under-lock re-read: The season row ids come from the charge's coverage (the worker) or the member's own season row (the check). Which invoice each row is on is read again under the lock. Xero is asked before the transaction whether the other invoice is voided or deleted. An invoice linked after that answer was not asked about, so it counts as live.
- Status-guarded claim and proof that a lost claim runs no side effect: The worker's `INVOICE_CREATED` write, guarded on a live charge status, still comes first. When it matches nothing, the transaction returns before anything is recorded. The task is raised only when none exists, open or resolved, for that row and pair of invoices, looked for under the row lock.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `xero-subscription-invoices.ts`: #6155, #5822, #5737, #5547, #5622, #5153, #5119, #4496, #4443, #4390. On `xero-membership-sync.ts`: #6154, #5927, #5547, #5555, #5463, #5322, #5077, #4443, #4135, #3370. On `membership-subscription-billing.ts`: #6201, #6195, #6175, #5927, #5632, #5547, #5555, #5463, #5322, #5119; the only merges on `subscription-family-invoice-holds.ts` are the first two. On `xero-inbound/invoice.ts`: #6203, #6112, #6100, #6031, #5761, #5547, #5555, #5017, #4596, #4543.
  #6201 (ALP-1330) reported this overwrite and left it; its rule for a child's own invoice is unchanged. #6195 (ALP-1303) put the family rule in one module, so the preview and the confirm both read the new record. #6154 (ALP-1253) deletes only unbilled rows and already deactivates every link of a deleted row.
  Counterpart writers are listed in `docs/CONCURRENCY_AND_LOCKING.md` under "A member's second live subscription invoice". The open pull requests on 31 Dec 2026 (#6228, #6224, #6223, #6221) change none of these files.
  Tests: `subscription-second-live-invoice.realdb.test.ts` runs the worker, a check that straddles it, a row paid while the worker is in Xero, and an invoice replaced meanwhile. Old and new code can run side by side: there is no migration, and an old instance ignores the new link role and behaves as `main` does.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

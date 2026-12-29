<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1330`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription billing. No writer, key or lock is added, moved or reordered (`INV-LOCK-001` to `INV-LOCK-003`). `confirmSubscriptionBillingPreview` still takes one advisory key, the season key from `lockSubscriptionBillingSeason`, before anything else, and writes the same rows in the same order.
  What changes is one answer inside the confirm's existing read of a family's invoice holders (`isFamilyStillClear`, ALP-1303). That query selects two more columns of the holder's own charge, and one kind of invoice, the one the holder's own part-season charge raised, no longer holds the family. Pricing the holder can read one more fee, through the preview's memoized fee lookup, on the same transaction. It takes no lock and adds no wait.
- Immutable pre-lock key source and mutable under-lock re-read: The season year comes from the preview and does not change. Under the key the confirm rebuilds its preview, then asks the family rule again just before each family's charge, both as before. The holder's subscription, its charge and the charge's invoice come from that one read, so they are compared as they stood together.
  The invoice worker writes the invoice's id to the charge and to the season row in one transaction, without the season key. A read before it commits finds no live invoice, and a read after it finds the pair matching. Both bill the family. The Xero membership check, which also takes no season key, can link a different invoice to the row: the pair then does not match, and the family is held if the season-start tier has no per-member fee.
  That hold lasts only while the pair differs. The invoice worker overwrites whatever invoice the season row held, unless the row is paid, and a later check fetches the charge's own invoice. So a family invoice first found on the child's own contact between the confirm and the worker's save is lost from the row. That overwrite is on `main` already and is reported in the description, not changed here. Its effect does change: at a club with no fee for the age group the child left, `main` still held the family after the overwrite, and this change bills it, as `main` already does at a club with a per-member Child fee.
- Status-guarded claim and proof that a lost claim runs no side effect: No status claim is added or changed. The refusal is still the "Billing preview changed" error, thrown inside the transaction before the family's charge is written, so no charge, coverage claim or queued invoice is kept.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `membership-subscription-billing.ts`: #6195, #6175, #5927, #5632, #5547, #5555, #5463, #5322, #5119, #4496. On `subscription-age-up-billing.ts`, `subscription-family-invoice-holds.ts` and `subscription-billing-season-lock.ts`: #6195, #6154, #5927, #5632, #5547, #5322.
  #6195 (ALP-1303) put the family rule in one module that the preview and the confirm both ask; this change is inside that rule, so both get it. #6175 (ALP-1263) refuses when a member the charge covers is found paid or invoiced, and is not touched. #6154 (ALP-1253) makes the Xero-link flush wait for the season key; it deletes only unbilled rows.
  Open pull requests were not checked: the build environment has no GitHub access.
  Tests: `subscription-flush-confirm-races.realdb.test.ts` saves the relative's own invoice, and in a second case another one, while a confirm is held on a real PostgreSQL. Old and new code can run side by side: keys and row shapes are the same, and an old instance only holds back a family the new one bills.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

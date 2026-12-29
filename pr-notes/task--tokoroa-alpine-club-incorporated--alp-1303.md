<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1303`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription billing. No key is added, moved or reordered (`INV-LOCK-001` to `INV-LOCK-003`). `confirmSubscriptionBillingPreview` still takes one advisory key, the season key from `lockSubscriptionBillingSeason`, before anything else, and writes the same rows in the same order.
  What is new is two plain reads just before each per-family charge is written: the family's active "already invoiced" marker, and the family's members who hold a live Xero invoice or an active coverage claim. A family with a charge closed as already paid gets a third: the subscription status of the members it covered. A holder with no assignment for the season can add one lookup of their role's default membership type. They take no advisory key and no row lock, so they add no wait and no deadlock.
  The writers this is about take no season key: the Xero membership check, which links an invoice to a member, the officer's family marker (MARK on the subscription-billing route) and the officer's manual paid mark and its reversal. The seasonal-assignment reconcile and a void release also change a covered member's status without the key; the locking guide's billing row has the whole list. New coverage claims are written only by a confirm, under the season key, so the only new ones a family can show here are this confirm's own, and those are left out by charge id.
- Immutable pre-lock key source and mutable under-lock re-read: The season year comes from the preview and does not change. Under the key the confirm rebuilds its preview, as before. It now also asks that preview's own family rule again, for one family, on the rows as they stand just before that family's charge. Read Committed gives each of those reads a fresh view of what has committed.
  What is left: whatever commits after a family's last read and before the confirm commits is not seen, and the family is billed, the same as if it had landed just after the confirm. In a run over the whole club that is still the rest of the run for a family billed early. Closing it would need the Xero check to take the season key, which the plan does not ask for.
- Status-guarded claim and proof that a lost claim runs no side effect: No status claim is added. The refusal is the existing "Billing preview changed" error, thrown inside the transaction before the family's charge is written, so no charge, coverage claim, season row, audit entry or queued invoice is kept for anyone: the confirm writes its Xero outbox rows in the same transaction, so they roll back with it and the worker sees them only after a commit. The race suite checks that nothing was billed and that a fresh preview leaves the family out.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on `membership-subscription-billing.ts`: #6175, #5927, #5632, #5547, #5555, #5463, #5322, #5119, #4496, #4135. On the season key: #6154, #5632, #5322. On `xero-membership-sync.ts`, the counterpart writer: #6154, #5927, #5547, #5555, #5463, #5322, #5077, #4443, #4135, #3370. On the locking guide since #6175: #6177, #6180, #6155, #6184, #6187, #6189; none changes the billing row or the season key.
  #6175 (ALP-1263) refuses when a member the charge COVERS is found paid or invoiced; this covers the family's other members and leaves that check alone. #6154 (ALP-1253) makes the Xero-link flush wait for the season key; the flush only deletes unbilled rows, so it cannot add an invoice here. #4135 set the rule for re-billing a closed family beside a difference invoice; it is moved, not changed.
  Open pull requests were not checked: the build environment has no GitHub access.
  Test: `subscription-flush-confirm-races.realdb.test.ts`. Old and new code can run side by side: keys and row shapes are the same, and an old instance only keeps the old gap.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1344`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription billing. No writer, key or lock is added, moved or reordered (`INV-LOCK-001` to `INV-LOCK-003`). `confirmSubscriptionBillingPreview` still takes one advisory key, the season key from `lockSubscriptionBillingSeason`, before anything else, and writes the same rows in the same order.
  What changes is whether the preview raises one warning. The planner's existing read of a member's season charge selects one more column, `prorationRule`. Recognising the charge can also read the old and new age groups' fees, and the new one's on the day the charge was decided, and the club's time zone once, all on the same client. It takes no lock.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The season year comes from the preview, and the confirm rebuilds the preview under the season key, so the warning is worked out again from what is stored then.
- Status-guarded claim and proof that a lost claim runs no side effect: None added or changed. A stale preview is still refused with "Billing preview changed" before anything is written.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merges that touched `subscription-age-up-billing.ts`: #6201, #5927, #5547 (all there are); `subscription-age-up-pricing.ts`: #6201. The last ten on the preview and confirm that call them, `membership-subscription-billing.ts`: #6201, #6195, #6175, #5927, #5632, #5547, #5555, #5463, #5322, #5119.
  #6201 (ALP-1330) made `moveIntoOwing` the one answer to whether a member aged into owing and at what tier, and this change asks it. Its `partSeasonTierOn` is untouched. #6195 (ALP-1303) and #6175 (ALP-1263) decide whether a family or a covered member may be billed, and neither reads this warning.
  Open pull requests were not checked: the build environment has no GitHub access.
  Old and new code can run side by side: the rows are the same, and only the warning differs. The warning is part of the confirmation token, so a preview that shows the false one on one version is refused by the other as changed, and must be refreshed once.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

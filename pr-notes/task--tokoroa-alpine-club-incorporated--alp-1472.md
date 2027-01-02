<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1472`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Membership approval writes one more column, `Member.rejoinedOn`, in the statement before the one that fills an empty Joined Date, in the same transaction and under the locks it already holds. A member merge writes the latest return on either record, or the later of two Joined Dates, in its existing field update. No advisory key, row lock or order is added or changed (`INV-LOCK-001`, `INV-LOCK-002`), and there is no new lock site to register (`INV-LOCK-003`). The billing preview and confirm read the column where they read `joinedDate`, and stop reading the season row's creation date.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The approval's member ids and its club day are the ones it already stamps `joinedDate` with. The merge derives the value from the fresh read it takes of both members under their row locks, as for every merged field. The confirm rebuilds its preview under the season key, so a day written before that read refuses a preview made without it.
- Status-guarded claim and proof that a lost claim runs no side effect: No new claim. The approval's write matches only a member whose Joined Date is before the approval day, and it rolls back with the approval. A Xero check and a contact unlink no longer have any bearing on the day a charge counts from: `subscription-age-up.realdb.test.ts` runs both, before and after, on PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merges on `membership-subscription-billing.ts`: #6270, #6232, #6229, #6201, #6195, #6175, #5927, #5632, #5547, #5555. On `subscription-age-up-billing.ts`: #6232, #6204, #6201, #5927, #5547. On `nomination.ts`, whose approval calls the changed `member-joined-date.ts` (#5547): #6261, #6232, #5927, #5626, #5547, #5555, #5428, #5119, #5114, #5100. On `member-merge.ts`: #6261, #6232, #6184, #6154, #6061, #5956, #5801, #5809, #5547, #5427. Their combined code was read as it stands on `main`, not one pull request at a time. Counterparts that add or delete a season row (the membership check, the billing confirm, the contact flush) are unchanged. Old and new code can run side by side: one nullable column the old release never names. An approval an old pod makes of a returning member during the deploy records no day, so a mid-season age-up is counted from their birthday, and the preview warns to check their Joined Date.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

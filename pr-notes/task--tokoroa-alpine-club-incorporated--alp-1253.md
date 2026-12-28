<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1253`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Two writer classes, no new key (`INV-LOCK-001` to `INV-LOCK-003`).
  Subscription billing: `flushMemberSubscriptionHistory` now joins the existing season key through its one mint, `lockSubscriptionBillingSeason`. It takes the key of every season the member has a row for, oldest first, before any other lock, then its hosting `Member FOR UPDATE NOWAIT` as before. It takes no global, lodge or member advisory key, so nothing that holds those waits behind a billing run through it. The writer index names it.
  A flush over several seasons can hold an older season's key while it waits for a newer one, so a confirm of the older season can answer its existing 503 with nothing written. A confirm of a season the member has no row for is not waited for: it can still refuse the flush's `NOWAIT`, which writes nothing and is retried, as before this change.
  Family membership: the four doors that add a member who may already be there take no key for it. They share one `INSERT ... ON CONFLICT DO NOTHING`, which waits on the row itself. The row order is now the same everywhere: partner invite token, membership, `Member`, group. A door that also writes the `Member` row inserts first. The group edit makes both its membership changes before it clears `billingFamilyGroupId`, and the group delete removes the group's invite tokens before its memberships.
  Partner claim: `claimPartnerInviteToken` now takes the existing partner-link keys of both members, in the helper's sorted order, before its first row. It took them only after the join, so a dependants link holding them could deadlock with it. `formPartnerLinkOnClaim` takes them again, which costs nothing.
- Immutable pre-lock key source and mutable under-lock re-read: The season years come from the member's own rows, and a row's season never changes. After the keys are held, the flush reads the rows and their charge coverage again, only for the seasons it holds, and decides from that read alone.
- Status-guarded claim and proof that a lost claim runs no side effect: No status claim is added. The insert's own count says whether this call added the member, and the partner claim records "already a member" from it. A flush that waited for a confirm finds the row billed, deletes nothing for it and reports a count without it.
  Mutation checks, each guard removed once (failed of the tests run): the helper back to an `upsert` 17 of 132; the link route writing the member row first 3 of 59; the request review doing so 3 of 38, with PostgreSQL 40P01 seen; the flush without the season key 6 of 13, locking after its deciding read 3 of 13, on the default timeout 2 of 13, newest season first 1 of 8, reading seasons it does not hold 1 of 8; the group delete leaving invite tokens to the cascade 3 of 107, with 40P01 seen; the group edit clearing the billing family before its insert 2 of 107, with 40P01 seen; the claim taking the partner keys only after the join 2 of 131.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on the changed production files: #5927, #5632, #5547, #5555, #5463, #5456, #5454, #5460, #5449, #5434. #5322 and #5632 brought the season key and its waiter budget, which this reuses. #5547, #5555 and #5927 changed neither the key nor the flush's delete.
  Open PRs examined on 28 Dec 2026: #6150, #6151, #6152. None edits a file under family or membership billing. #6151 and #6152 edit other sections of the locking guide, and #6152 adds other lines to `kept-change-realdb.sh`.
  Counterparts read: billing confirm, exception refresh, liability clear-up and age-up (all hold the season key); the group edit, group delete, request removal, bulk update, archive, cancellation, account deletion and merge (each takes its member-lifecycle key before its family delete, or takes none). Tests: `family-membership-removal-races.realdb.test.ts`, `subscription-flush-confirm-races.realdb.test.ts`. Old and new code can run side by side: keys and row shapes are the same, and an old instance only keeps the old, rare failure.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

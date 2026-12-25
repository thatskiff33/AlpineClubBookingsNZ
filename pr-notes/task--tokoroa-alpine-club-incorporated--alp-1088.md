<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1088`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None, and no lock key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`: no tier, order or registered site changes). Only browser components change. They send the same requests as before to the delete, refund appeal, Internet Banking switch, change request and group booking routes, and word the replies differently. No route, transaction, lifecycle, capacity, settlement, credit, webhook or cron code changes.
- Immutable pre-lock key source and mutable under-lock re-read: None. Nothing here locks or reads the database.
- Status-guarded claim and proof that a lost claim runs no side effect: None. No claim is added or changed, and no request is retried by itself: a lost reply tells the person what to check first.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6041 (the base of this work: it added `booking-control-refusals.ts` and `writeForAudience`), #6037, #6035, #6034 and #6022 (wording only). For what each route may already have saved when a reply is lost, the last merges to the routes were read: #5788 (Internet Banking switch replay), #5794, #5930 and #5829 (refund appeal), #4634 (change requests), and #5492 and #5481 (group bookings). None shares a writer with this change. The two other open PRs, #6049 and #6053 (card refund records), change none of these components; #6049 only shares `docs/ARCHITECTURE.md`, in another section.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

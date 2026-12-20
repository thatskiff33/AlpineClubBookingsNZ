<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1016`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. The refund-row tests extend `cancellation-retained-hand-back.test.tsx`'s
linked-guest check too: a non-card refund row now reads "Refund or credit" to
every viewer, so that check strips the generic label before asserting the guest
reads no credit.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.

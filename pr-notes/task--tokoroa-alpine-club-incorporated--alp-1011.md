<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1011`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

Two existing type-test cases (`computedKey`, `recordBag`) now hold a
`reset-password` link instead of a `magic-login` one. With the route check in
place, the wrong-route link was refused by the route test as well as by the
string-key guard, so removing that guard no longer left an unused directive.
A right-route link pins the string-key guard alone again.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.

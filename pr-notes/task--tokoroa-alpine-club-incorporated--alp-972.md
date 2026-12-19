<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-972`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- `sendEmail` takes a name that may be omitted (`string | undefined`) and checks it as `N | DefaultTemplateName`, so plain data compiles and a link is refused.
- `sendToAdmins`'s `build` form forbids the direct-content fields, and `sendAdminAlertTo`'s `emails` is `readonly UnbrandedEmailString[]`.
- Explicit type arguments on the four senders cannot be refused by the types; `token-email-sender-census.test.ts` refuses them under `src/` outside the type test.
- `sendToAdmins` keeps main's run-time expression; a type-only `!` on `input.build` replaces the earlier `&& input.build` guard, so no run-time change.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.

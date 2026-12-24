<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1084`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None, and no lock key. The one file on a sensitive path is `src/lib/admin-xero-contact-groups.ts`, a browser-side reader of `GET /api/admin/xero/contact-groups`; it only imports the module gate's 404 test under its shared name (`isModuleGatedNotFound`, same condition). No route, transaction, lifecycle, capacity, settlement, credit, webhook or cron code changes.
- Immutable pre-lock key source and mutable under-lock re-read: None. Nothing here locks or reads the database.
- Status-guarded claim and proof that a lost claim runs no side effect: None. No claim is added or changed; the screens send the same requests as before and only word the replies differently.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6037 (the base of this work: it added `xero-read-refusal.ts` and last changed the group reader) and #6035, #6034, #6022 and #6015 (the last merges to `refused-write.ts`, wording only). None shares a writer with this change. Limit: open PRs could not be listed from this sandbox. Tests: `xero-read-refusals.test.ts` checks the shared 404 test against the reply the module gate itself sends.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

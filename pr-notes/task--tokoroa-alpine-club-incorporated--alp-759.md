<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-759`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- PR #5095 and later merged work had already built the matcher (`e2e/helpers/admin-url.ts`), the literal-URL census (`admin-url-census.test.ts`), the conversion of every listed admin URL assertion and the four Website files, and the first version of `e2e/admin-hubs.spec.ts`. This PR builds only what was missing: `adminUrl(id)` with one-segment `[param]` matching, the off-state smoke spec, the Preview as role spec (a `test.fixme` until C15 merged), per-persona palette coverage, and the switcher's palette check.
- The off-state spec picks, per hub, the first moved static page with no module flag and the plain area admission, so it does not depend on a module another spec toggles.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. Test and documentation changes only.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Builds on #5095 (E2E admin URLs from the registry), #5654 and #5771 (C12a/b), #5789 (C13), #5794 (C15) and #5539 (C11). No writer touched.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

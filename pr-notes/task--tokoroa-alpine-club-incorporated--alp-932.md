<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-932`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — tests and docs only, so no material deviation as docs/agents/ISSUE_WORKFLOW.md ("Plan deviation") defines it: no table, column, money path, provider call or invariant added. Declared for the reader: the unit cases live in `src/lib/__tests__/admin-url-census.test.ts`, the suite that already pins the `adminUrl` matchers (the plan named `admin-hubs-registry.test.ts`, which does not import the helper); after review, `SETTLED_PARAM` is exported and the census derives its rows from it, checks each page's source text still calls `useAdminListUrlSync(` and `params.set("<key>",` (a source-text tie, not proof that every load writes the parameter), and refuses a bare `adminUrl(<self-moving id>` in any `toHaveURL` or `waitForURL`; the palette test in `e2e/admin-hubs.spec.ts` picks `adminSettledUrl` through `isSelfMovingAdminPage`; and no `changelog.d/` fragment is added, since the change touches no application code and has nothing to tell a club administrator.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. Playwright specs, their URL helper, a unit test and one doc paragraph only; no writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

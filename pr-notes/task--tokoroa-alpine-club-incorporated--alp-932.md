<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-932`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — no material deviation as docs/agents/ISSUE_WORKFLOW.md ("Plan deviation") defines it: tests and docs only, no table, column, money path, provider call or invariant added. Declared for the reader: the unit cases live in `src/lib/__tests__/admin-url-census.test.ts`, the suite that already pins the `adminUrl` matchers (the plan named `admin-hubs-registry.test.ts`, which lists the helper as a registry importer but does not import it); the mutation probe makes `adminSettledUrl` drop its required parameter, because removing a map entry is a type error rather than a test failure; and no `changelog.d/` fragment is added, since the change touches no application code and has nothing to tell a club administrator.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. Playwright specs, their URL helper, a unit test and one doc paragraph only; no writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

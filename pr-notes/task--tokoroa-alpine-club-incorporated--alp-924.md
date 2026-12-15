<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-924`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — no material deviation as docs/agents/ISSUE_WORKFLOW.md ("Plan deviation") defines it: no table, column, money path, provider call or invariant is added, and nothing goes beyond the task's scope. Declared for the reader, narrower than planned: the plan's E2E sweep (adding the URL, no `[data-route-loading]` and `toHaveTitle(/\S/)` after each bare open of a self-moving admin page in `bank-refund-void-follow-up.spec.ts`, `admin-roles.spec.ts`, `admin-member-detail`, `membership-application`, `waitlist` and the plain Booking Requests opens such as `whole-lodge-request`) is not in this PR, held back by the lane's size cap of about 1,500 changed lines. And `replaceOwnSearch` hands Next the current history state without its `__NA`/`_N` markers, rather than `history.state` whole as `src/lib/stripe-return.ts` does, so Next's patched `replaceState` tells the router (it copies the markers back itself); an implementation detail of the planned writer.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. Client-side address writing in admin pages, their tests, Playwright specs and docs only; no server writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

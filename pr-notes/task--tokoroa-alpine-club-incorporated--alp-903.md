<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-903`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The approved plan had `e2e/admin-search-address-title.spec.ts` assert that
  the blank page title is seen once the address carries `tab=`; the spec now
  asserts that the `<title>` element leaves the document at the
  `?tab=approvals` address, and attaches the blanks without asserting them.
  Why: the blank depends on timing (seen after the `tab=approvals` move in 5
  of 5 runs on one build and 86 of 90 on another), while the removal at that
  address happened in all 60 runs that recorded it (figures in
  `docs/E2E_PLAYWRIGHT.md`, flake invariant 9). Approved by the lane in its
  review of #5823 (15 Dec 2026); not an owner decision.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. A Playwright spec, the accessibility fixture, its contract test and docs only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

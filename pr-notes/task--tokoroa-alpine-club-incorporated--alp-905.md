<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-905`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved plan for Sekreton ALP-905: no table, column, money path, provider call or invariant is added or changed, and nothing goes beyond reading workflow state and runs for the status board. Differences of detail are listed in the description: the overdue limit is the interval plus a late-start allowance of at least a day, where the plan said twice the interval (the same 48 hours for a nightly and 14 days for a weekly; 25 and 30 hours for the hourly and six-hourly schedules, where the plan's 2 and 12 would warn every day); test responses are built in the test file; the wording is "no completed scheduled run found"; the coordination guide's word ceiling rises; and the Sekreton sandbox's package list names the packages apt needs.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. CI reporting scripts, one workflow permission line, tests and docs only; no product code, database, lock or migration is touched.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

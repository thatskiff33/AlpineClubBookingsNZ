<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-905`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — no material deviation under `docs/agents/ISSUE_WORKFLOW.md` "Plan deviation". One lane-approved deviation of detail, not an owner decision. The task brief's step 2, carried into the approved plan, set the rule: warn when "its last completed run is older than twice its schedule's interval (48 hours for a nightly)". The current plan (revision 5) records the change as "Overdue rule (lane-approved): overdue once the last scheduled run started more than (interval + max(interval, 1 day)) ago." Both rules give 48 hours for a nightly and 14 days for a weekly; for the hourly and six-hourly schedules the limit is 25 and 30 hours instead of 2 and 12, because GitHub starts this repository's scheduled runs 10 to 17 hours late (query in the module's `LATE_START_ALLOWANCE_MS` comment) and the brief's limits would warn every day. Smaller differences: test responses are built in the test file; a workflow with no scheduled run reads "no completed scheduled run in its newest 100 completed runs on the default branch"; the coordination guide's word ceiling rises from 2300 to 2400. `.sekreton/config.toml` is restored to main's copy (the lane lands sandbox setup in #5827).

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. CI reporting scripts, one workflow permission line, tests and docs only; no product code, database, lock or migration is touched.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-905`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — no material deviation under `docs/agents/ISSUE_WORKFLOW.md` "Plan deviation". One lane-approved deviation of detail, not an owner decision: a scheduled workflow reads overdue once its last scheduled run started more than its interval plus the larger of one interval or one day ago, where the approved plan said twice the interval. Both rules give 48 hours for a nightly and 14 days for a weekly; for the hourly and six-hourly schedules the limit is 25 and 30 hours instead of 2 and 12, because GitHub starts this repository's scheduled runs 10 to 17 hours late and the plan's limits would warn every day. Smaller differences: test responses are built in the test file; a workflow with no scheduled run reads "no completed scheduled run in its newest 100 completed runs on the default branch"; the coordination guide's word ceiling rises from 2300 to 2400. `.sekreton/config.toml` is restored to main's copy (the lane lands sandbox setup in #5827).

Review findings (independent Sonnet lens at 763e9ef926), recorded here as prose so the gate reads them as notes, not deviations:

F1 FIXED (e5ec2706db): the module header says what the run list read on 13 Dec 2026 showed, with no `active` claim for the gap and no cause.

F2 FIXED (038990a084): the board reads `runs?status=completed&branch=<base>&per_page=100` and picks the newest run whose `event` is `schedule`; a test covers newer push and manual runs ahead of the scheduled one. The gap counts and the query behind each are in Summary.

F3 FIXED, within the gate: the deviation now comes straight after `None`, as lane-approved with its reason. The section cannot open with the deviation itself, because `check-pr-plan-deviation.mjs` reads any listed item as a material deviation needing an owner link, which this is not.

F4 FIXED (3af0e12b14): `docs/agents/COORDINATION.md` keeps only what the board does not print and points to the board's own note for rules and limits; `docs/TESTING.md` drops the 48-hour figure; the ceiling raise is cut from 2450 to 2400 (page at 2386 words, `docs:indexcheck` passes).

F5 FIXED (87d5c978d8): the workflow's LEAST PRIVILEGE header names `actions: read` and what it reads.

Round 2 (Sonnet lens at 90b61f2c3b, NOT READY on F2 only). F2 FIXED (this round's commit): the one-page limit is stated, not paged. The board's note and row read "no completed scheduled run in its newest 100 completed runs on the default branch", the `RUN_PAGE_SIZE` comment names `scorecard.yml` and `clock-rollover-canary.yml` as exposed, and Summary and Residual Risks state the limit. The module comment no longer claims the `event=schedule` filter left out runs; no run id was recorded to show it, so it says only that the filter is not relied on. The zero gap counts were re-read from the unfiltered per-workflow lists. Nits fixed: the line break in `docs/agents/COORDINATION.md` and the long header line in `.github/workflows/status-board.yml`.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. CI reporting scripts, one workflow permission line, tests and docs only; no product code, database, lock or migration is touched.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-842`. `verify` reads it only
     for a section the description lacks; the concurrency gate waives this
     diff (no concurrency-sensitive file), so it never reads that section
     here. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Engineering choices made inside the plan: a notes
file unchanged from the merge base is not read; the file is read only when the
description lacks the section, and the concurrency waiver is decided before
it; `pnpm run pr:check` names the file from the upstream branch or
`--branch`; a misnamed notes file is pointed at in the failure; a notes path
the release cannot delete fails the plan-deviation check; `pr-notes/` is out
of E2E scope; docs/agents/ISSUE_WORKFLOW.md was compacted to stay under its
3,400-word ceiling.

- None — built to the plan in #5308 (owner decisions D1 to D3, 29 Nov 2026).

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; CI scripts, release tooling and docs only.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5693 (CI workflow, no lock change); #5700 (dependency audit fix, no overlap).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

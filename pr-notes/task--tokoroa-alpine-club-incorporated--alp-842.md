<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-842`. `verify` reads it only
     for a section the description lacks. This diff owes no concurrency
     declaration, but a section here is still judged by the same rules.
     pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Engineering choices made inside the plan: a notes
file unchanged from the merge base is not read; the file is read only when the
description lacks the section, and on a diff that owes no concurrency
declaration an unreadable notes path is ignored while a section in the file is
still validated; `pnpm run pr:check` names the file from the upstream branch or
`--branch`; a misnamed notes file is pointed at in the failure; a notes path
the release cannot delete (nested, not `.md`, not a regular file, or a name
git prints quoted) fails the plan-deviation check, using the same path rule as the release step;
`pr-notes/` is out of E2E scope; docs/agents/ISSUE_WORKFLOW.md was compacted to
stay under its 3,400-word ceiling.

- None — built to the plan in #5308 (owner decisions D1 to D3, 29 Nov 2026).

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; CI scripts, release tooling and docs only.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5693 (CI workflow, no lock change); #5700 (dependency audit fix, no overlap).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

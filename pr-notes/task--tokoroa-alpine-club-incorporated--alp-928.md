<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-928`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the lane-approved plan for Sekreton ALP-928 (no GitHub issue, under the owner's 6 Dec 2026 rule): a lockfile-only move within each parent's declared `^6` range, produced by `pnpm update semver --recursive --depth Infinity --lockfile-only`, with no override and no `minimumReleaseAgeExclude`.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; lockfile, changelog fragment and this notes file only.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5730 (ALP-865 glob/terser lockfile move, same shape, no overlapping entry).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

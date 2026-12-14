<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-911`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the brief (Sekreton ALP-911). The Sekreton sandbox package list in `.sekreton/config.toml` also changes, because the Sekreton run required its failed setup to be repaired in this work; it changes no product file.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. Docs wording, four screenshots, one shell comment and the sandbox package list only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

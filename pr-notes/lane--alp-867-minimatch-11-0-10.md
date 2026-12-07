<!-- #5308: this pull request's notes file, named from its head ref
     `lane/alp-867-minimatch-11-0-10`. `verify` reads it only for a section the
     description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. Lockfile only.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5733 (ALP-865, the `glob` and `terser` moves from the same advisory sweep) is the last change to the lockfile's advisory entries. No open pull request edits `pnpm-lock.yaml` or `package.json`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

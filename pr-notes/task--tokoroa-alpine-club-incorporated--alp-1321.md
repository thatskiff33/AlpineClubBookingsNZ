<!-- ALP-1321: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1321`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). This changes which CI shard runs each real-PostgreSQL test file, and how the load volume seeder closes its database connection. The seeder writes the same rows. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No product lock is taken. The test-only lock that makes the files in a shard take turns is unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5670 split these files into shards, #6146 made the shards the only place they run, and #6141 and #6135 last changed how the job checks out its commit. The four shards, their databases, the check that every file ran and the `verify` poll are unchanged. `realdb-ci-coverage-census` proves every file is in exactly one shard.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

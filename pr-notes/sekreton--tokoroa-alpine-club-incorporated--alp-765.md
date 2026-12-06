<!-- #5308: the notes file of #5351's PR #5741, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-765`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The Vitest `projects` spike collected no files. For #5351 the policy lives in `realdb-timeouts.ts`, applied by `vitest.setup.ts` using the run's resolved limits from `vitest.global-setup.ts`. The sizing rule gives 20 s each; the chosen floors are 30 s per test for slower runners and 60 s per hook for whole-database setup.
- Measured cold and alone: 268 of the 270 `*.realdb.test.ts` files; `booking-ledger-history-seed` is quarantined and skips without its own database, and `concurrency-lock-races` was stopped at 915 of 1,956 tests, all passing, as a 6 GiB-heap re-run neared the sandbox's 4 GiB memory limit; its row in `docs/REALDB_COLD_TIMINGS.md` is partial. The five plain `.test.ts` migration-drift database suites are outside the policy and were not measured.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Test support only: `realdb-file-serialisation.ts` keeps its per-file session advisory lock `REALDB_FILE_LOCK_KEY` [4367, 1] and its wait with no hook timeout (`REALDB_FILE_WAIT_TIMEOUT = 0`, pinned by `realdb-timeouts.test.ts`); only where `isRealdbTestFile` is imported from changed. No product writer, transaction or lock key is touched.
- Immutable pre-lock key source and mutable under-lock re-read: None; no product lock site changed.
- Status-guarded claim and proof that a lost claim runs no side effect: None; no status transition changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5331 (Xero sync-now suite's own 60 s limit, now covered by the policy); #5670 (realdb file list and sharding, whose `REALDB_FILE` pattern the policy reuses); #5700 (xero-inbound-run-claim hook timeout, covered by the 60 s hook limit). `realdb-file-serialisation.test.ts` and `realdb-timeouts.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

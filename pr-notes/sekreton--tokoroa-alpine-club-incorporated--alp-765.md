<!-- #5308: the notes file of #5351's PR #5741, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-765`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Built to the 22 Nov 2026 engineering decision on
#5351 (parts D and E). Engineering choices made inside it: the policy is
applied from `vitest.setup.ts` with `vi.setConfig`, not a `projects` split
(which collected no files when tried); `vitest.global-setup.ts` hands the run's
own limits to the workers so the policy raises a limit but never lowers a
`--testTimeout`/`--hookTimeout` flag; `isRealdbTestFile` moved to
`realdb-timeouts.ts` so the global setup loads it without `pg`, and its callers
import it from there; `concurrency-lock-races` could not be measured cold in the
sandbox (out of memory at Node's default heap), a stated limit recorded in
`docs/REALDB_COLD_TIMINGS.md`. #5349's removal of the per-file scratch
constants is not in this pull request.

- None — built to the plan in #5351.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. Test support only: `realdb-file-serialisation.ts` keeps its per-file session advisory lock `REALDB_FILE_LOCK_KEY` [4367, 1] and its wait with no hook timeout (`REALDB_FILE_WAIT_TIMEOUT = 0`, pinned by `realdb-timeouts.test.ts`); only where `isRealdbTestFile` is imported from changed. No product writer, transaction or lock key is touched.
- Immutable pre-lock key source and mutable under-lock re-read: None; no product lock site changed.
- Status-guarded claim and proof that a lost claim runs no side effect: None; no status transition changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5331 (Xero sync-now suite's own 60 s limit, now covered by the policy); #5670 (realdb file list and sharding, whose `REALDB_FILE` pattern the policy reuses); #5700 (xero-inbound-run-claim hook timeout, covered by the 60 s hook limit). `realdb-file-serialisation.test.ts` and `realdb-timeouts.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

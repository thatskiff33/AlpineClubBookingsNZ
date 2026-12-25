<!-- ALP-1137: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1137`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only which CI job runs the race protocol file changes. The file itself, every suite it imports and every lock they test are untouched, so no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken or moved. The realdb files still take turns on the race database through the test-only lock in `src/lib/__tests__/support/realdb-file-serialisation.ts`, which is not changed.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the workflow and these guards are #6060, #5920, #5909, #5895, #5881, #5862, #5857, #5854, #5835 and #5819. #6060 (finished race-harness suites release their database clients) is the one this touches: its census now reads the harness's imports through a helper both tests share, and still finds the same 183 suites. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

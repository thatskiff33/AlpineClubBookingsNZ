<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-912`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The changelog and size-allowance fragments are named
  `alp-912-kiosk-main-landmark.md`, the Sekreton lane form the fragment READMEs
  name, not the bare slug the plan wrote.
- The browser half of the mutation probe was not completed locally: with the
  kiosk's day-view `<main>` removed, the dev-server sign-in was refused at the
  two-factor step after repeated sign-ins, so the run never reached the kiosk.
  The unit census half failed as expected, and CI's production-build E2E runs
  the new spec.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Markup, tests and fragments only.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. #5815 and #5817 (merged) touched the same layout census and unmatched-URL spec; this branch is merged with main after both.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

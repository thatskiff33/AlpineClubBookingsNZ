<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-903`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved Sekreton ALP-903 plan: the probe reproduced the title blank, so the spec asserts today's blank in its last assertion (the product fix flips it), flake invariant 9 records the result, and the accessibility report names where each audit was raised. No product file changes; the shared address writer waits for the lane. One fix the branch's CI needed, not material: adding the spec re-dealt the E2E shards and exposed an order dependence in `e2e/config-transfer.spec.ts`, which now proves recent sign-in before waiting for its export download (flake invariant 11).

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. A Playwright spec, the accessibility fixture, its contract test and docs only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

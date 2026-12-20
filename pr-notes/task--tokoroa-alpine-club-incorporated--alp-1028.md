<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1028`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Comment IDs only; the late-capture writer still takes the global advisory lock (1) alone.
- Immutable pre-lock key source and mutable under-lock re-read: The key is constant; no read or transaction changed.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim changed; the OPEN guard and existing replay handling are unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #4171 (late-capture recovery) and #2783 (both handlers); only comment IDs changed in the handlers, recovery and webhook tests.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

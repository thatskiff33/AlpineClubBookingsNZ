<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-850`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The diff removes a duplicate, unreachable refusal from a pure function (`authenticatorEnrolmentBlock`) and edits tests and docs. No route, writer or lock is touched.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition. Factor enrolment (`enrollTwoFactor`) and the session's verified mark are unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5585 (ALP-811, the enrolment proof asked after this rule), #5582 (ALP-810, the rule itself: `enrolmentWaitsForSignInChallenge` asked through `signInChallengeEnrolmentBlock`), #5617 (#5610, authenticator code single use) and #5548 (ALP-638) are the last merged PRs on these routes; none of their code is changed here, and `two-factor-routes.test.ts` now pins the refusal at route level for the session the removed copy covered. Open PRs were not listable from this sandbox (no GitHub access); the lane checks them before the PR goes ready.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

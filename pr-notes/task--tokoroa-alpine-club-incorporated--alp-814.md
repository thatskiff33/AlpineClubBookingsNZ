<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-814`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The diff flips `OFFICER_SIGN_IN_ENFORCED` (a compile-time constant) and, in the session refresh, stops carrying an earlier sign-in pass forward when a required officer's challenge starts mid-session. That is a decision on the session token, not a database write. The grace stamp it makes live (`stampOfficerGraceStart`) is the existing set-if-null `UPDATE ... NOW()` from #4618, unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition. Challenge consumption stays the single-use claim in `consumeTwoFactorSessionChallenge`; this PR only records its kind on the token.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5763 (ALP-850), #5585 (ALP-811), #5582 (ALP-810), #5548 (ALP-638) and #5617 (#5610) are the last merged PRs on these files; their rules are kept (`signInChallengeEnrolmentBlock`, `requireEnrolmentProof`, `signInChallengeOwed`, single-use codes). The grace-stamp race (`officer-two-factor.realdb.test.ts`, #4618) and the reauth races (`session-reauth.realdb.test.ts`, #4616/#4617) are unchanged and run in PR CI's race job. Open PRs were not listable from this sandbox (no GitHub access); the lane checks them before the PR goes ready.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

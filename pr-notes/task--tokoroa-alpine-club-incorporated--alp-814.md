<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-814`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Member-credential writers only. `clearMemberSecondFactors` (`src/lib/officer-factor-reset.ts`) keeps its existing `lockMemberFactorRow` row lock, its only lock, and changes only the value it binds (the app's instant instead of `NOW()`) and, for a required officer, sets grace to the earlier of its current stamp and that reset. `stampOfficerGraceStart` stays the lock-free set-if-null `UPDATE` (#4618). `advanceOfficerGraceStart` is that same lock-free `UPDATE`: it moves grace later only for a required officer who does not yet satisfy, and only while the stored reset is still the ahead value that refresh read. `approveMcpConnection` writes one more column inside its existing `acquireMemberLifecycleLocks` transaction. No new key and no order change.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The member id keys the row lock, and the reset re-reads `isMemberOfficerTwoFactorRequired` under it.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The grace stamp is guarded by `twoFactorGraceStartedAt IS NULL`, and both racers read back the one stored stamp (`officer-two-factor.realdb`). The ahead-reset advance is guarded by the start being null or earlier than the instant it writes, and by `factorsResetAt` still equalling the reset it read; a reset that commits first is left as that reset wrote it. Challenge consumption stays the single-use claim in `consumeTwoFactorSessionChallenge`. This PR only records its kind on the token.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: These are the last merged PRs on these files: #5763 (ALP-850), #5585 (ALP-811), #5582 (ALP-810), #5548 (ALP-638) and #5617. This PR keeps their rules: `signInChallengeEnrolmentBlock`, `requireEnrolmentProof`, `signInChallengeOwed` and single-use codes. Counterpart race tests are `officer-two-factor.realdb.test.ts` (#4618) and `session-reauth.realdb.test.ts` (#4616, #4617). Open PRs could not be listed from the sandbox.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

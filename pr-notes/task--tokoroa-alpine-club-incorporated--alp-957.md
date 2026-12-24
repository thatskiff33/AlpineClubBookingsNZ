<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-957`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: one guarded single-row `EmailLog.updateMany`, the sender's gate write to a deferred email row (`senderEmailRow`, `src/lib/email/handover.ts`, #5616, `INV-INT-043`). No transaction, advisory key, tier or order (`INV-LOCK-001`, `INV-LOCK-002`); registered in the locking guide's stranded-email entry (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the row's id; PostgreSQL re-checks the guard (`FAILED`, attempts 1, a body kept) against the committed row once it holds the row's lock.
- Status-guarded claim and proof that a lost claim runs no side effect: the retry job's claim raises attempts and moves the row to `QUEUED`, so a late sender write matches nothing and is logged. As on `main`, `sendEmail` still alerts officers when it could not read the "No emails" switch, whether or not its write landed; it sends the member nothing on any gate result. `stranded-queued-email.realdb.test.ts` proves both orders on PostgreSQL: claim first (the late write changes nothing and the replay is recorded `SENT`) and gate write first (nothing is sent). It also proves a late fault write, during the replay or after it, never has the email sent twice.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last ten merged on these files: #5890, #5720, #5602, #5615, #5543, #5496, #5504, #5382, #5468, #5417, read from git history; of the five other pull requests open on 24 Dec 2026 (#6025 to #6029), none touches the email code. #5615 guards the retry job's own writes on the row as read or as claimed, and #5496 the inline sender's; this gives the deferred sender the same rule. Counterpart writers: `retryFailedEmails`' claim and pre-claim writes, `retireReplayableEmailRow`, and an officer's Try again (`requeueExhaustedEmailFailure`, which sets attempts 2). No schema change; the previous release's retry claim also raises attempts, so the guard holds during a blue-green switchover.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

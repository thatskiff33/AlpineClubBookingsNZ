<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1041`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: no writer, lock tier, lock key or order changed (`INV-LOCK-001`, `INV-LOCK-002`), and no lock site was added to register (`INV-LOCK-003`). The email-verification, email-change and booking-request writers take no advisory lock before or after this change. The same writes now start from a POST sent by a button instead of a GET sent on page load.
- Immutable pre-lock key source and mutable under-lock re-read: not applicable, no advisory lock is taken. The email-change transaction still checks inside itself that the new address is free, and still relies on the `Member_email_login_unique` index for the race it cannot see.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. `verifyBookingRequest` keeps its status-guarded `updateMany` from NEW, and only the winner emails the officers; the magic-link provider keeps its `used: false` conditional claim. Verifying and changing an email still delete the token in the same transaction as the write.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5940, #5542, #5102, #5100, #5064, #4562, #3946, #3628, #3124, #2920 are the last ten merged on these pages and routes; none changed a claim or a lock. Old and new versions running together during a deploy never spend a link twice: an old server answers the new POST with 405, and the new GET spends nothing. Tests: `src/lib/__tests__/email-link-token-spend.test.ts`, `src/app/__tests__/email-link-click-to-spend.test.tsx`, `src/lib/__tests__/p2002-constraint-narrowing.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The Xero contact update after an email change still runs after the transaction commits.

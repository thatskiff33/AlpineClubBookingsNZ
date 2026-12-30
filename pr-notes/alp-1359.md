## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Member two-factor count and lock, INV-LOCK-001 to INV-LOCK-003. No advisory lock, no transaction and no `FOR UPDATE`; the lock inventory is unchanged. `checkCodeAsCountedTry` takes a try with single-row guarded `updateMany` calls on `Member`, then runs the code check, whose own claim is one guarded `updateMany` as before.
- Immutable pre-lock key source and mutable under-lock re-read: The member id of the signed-in session. The count and the lock are never read and written back: each update carries its own condition, and PostgreSQL re-checks it on the committed row when tries queue on it.
- Status-guarded claim and proof that a lost claim runs no side effect: A try is admitted only by an update that matched one row (fewer than four counted, or exactly four, with no lock in force). A refused try never runs the check, so no code is spent, no session challenge is minted and the lock is not extended. `two-factor-counted-try.realdb.test.ts` proves it through the sign-in, identity re-check and both enrolment routes on PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last merged PRs on these files: #6206, #6030, #5770, #5617, #5585, #5582, #5434, #5300, #5114, #5056. Counterpart writers reconciled: `recordTwoFactorFailure` (passkeys and refused proofs, same count, unchanged), `clearTwoFactorLockout`, `enrollTwoFactor`, the officer factor reset, account erasure and retention anonymisation. Same columns and no migration, so the previous release and this one can run side by side.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1067`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No advisory lock, before or after (`INV-LOCK-001`: no tier; `INV-LOCK-002`: no key, no order). One new write: a complaint alert raised again by its redelivered report replaces the alert stored on its own `AlertCooldown` owed row, a single-statement `updateMany` by key that changes no stamp and no claim (registered in the locking guide's once-ever alert entry). The email retry job's existing guarded retirement (`retireReplayableEmailRow`), already in the writer index (`INV-LOCK-003`), now also runs for a complaint alert whose block was lifted. `clearEmailSuppression` also raises `EmailSuppression.liftCount` by one (a database increment) in its existing single-statement update, and the attempt log writes two more columns (`reportedSuppressionId`, `reportedBlockLiftCount`) in its existing create.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The block's id and lift count are read together when the alert is raised, travel with the alert and each copy's row, and never change. The block is read fresh, by both, before the job claims the row, so a lift at any moment after that first read is seen, whatever the clocks say.
- Status-guarded claim and proof that a lost claim runs no side effect: The retirement and the job's claim use the same guard (`emailRetryClaimWhere`: status `FAILED`, attempts and bodies as read), so only one can win. An unwanted row returns before the claim, so nothing is sent whether the retirement wins or loses. A check that throws leaves the row as found for the next run. Pinned by `cron-email-retry-still-wanted.test.ts` and `complaint-alert-replay.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs read: #6024, #5930, #5914, #5912, #5890, #5800, #5720, #5651, #5646, #5637, #5606, #5546. The open PR list could not be read from the sandbox. Counterparts: the once-ever alert sweep and its claim (`INV-INT-042`, unchanged), the stranded-email sweep (`INV-INT-043`, unchanged) and the waitlist's retirements (unchanged). Old code reads and writes both tables without the three new columns; a copy it wrote names no block and is replayed unchecked, so no alert is lost.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

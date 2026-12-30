<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1271`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None added or changed. The credit-release payment sweep (`recordOne`) still takes no lock and opens no transaction, so it joins no tier (`INV-LOCK-001`), has no order to keep (`INV-LOCK-002`) and adds nothing to the register (`INV-LOCK-003`). It now refuses more sends and makes no new kind of write.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable; nothing is locked. One query reads FAILED, PENDING and RUNNING attempts together, so Mark failed cannot move a payment between reads.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is added. A RUNNING row up to 15 minutes old may be a live send, so the sweep returns `waiting` with no Xero call and no alert. An older RUNNING row, a PENDING one, or one marked failed returns `held` with no Xero call. `credit-release-unfinished-payment.realdb.test.ts` proves on PostgreSQL that the waiting sweep leaves the row unchanged and that a later sweep then holds it. As on main, two overlapping sweeps are not excluded from each other by a lock.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged PRs on the sweep, `xero-stale-operations.ts`, `xero-operation-error-codes.ts` and `xero-invoice-payments.ts` are #6205, #6153, #6155, #6096, #6072, #6077, #6069, #5769, #5760 and #5547. #6155 (ALP-1198) added the hold for a payment Xero never answered, which this change extends through the existing `endedWithoutAnAnswer`. The counterpart writer is Mark failed and the bulk stale reset (`writeStaleRunningXeroOperationReset`), unchanged: the sweep waits on the same `isStaleRunningXeroOperation` that gates them, with creation time as a fallback for alerting only. Mark failed requires a RUNNING row with a start time. Open pull requests were not checked: this sandbox has no GitHub API access. No schema change, and code already deployed reads every row this change leaves.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, the named tests seen red, then put back (`R` is `credit-release-unfinished-payment.realdb.test.ts`, `U` is `credit-release-xero-payment.test.ts`):
  - the stale check removed, so a RUNNING row is waited for for ever: 10 red, including `R` "a row the sweep waited for, known by its start time, is held once 15 minutes pass with nobody touching it"
  - the wait removed: 6 red, including `R` "at 3 minutes it waits: nothing is sent and nobody is told"
  - the hold removed: 11 red, including `R` "at 1 hour it is held, one officer alert goes out, and Xero keeps one payment"
  - the `createdAt` fallback removed: 2 red, `R` "a row the sweep waited for, known by only its creation time, is held ..." and `U` "one with no start time ages from its creation ..."
  - `endedWithoutAnAnswer` put back to the single code: 4 red, including `R` "Mark failed does not send it again, and Resolve ends it"
  - separate FAILED and unfinished reads: `U` "Mark failed immediately after the attempt read cannot hide the payment" recorded instead of holding
  - charging resolved work against the run limit: `U` "a resolved payment leaves the run's slot for the next payment" recorded nothing for both error codes

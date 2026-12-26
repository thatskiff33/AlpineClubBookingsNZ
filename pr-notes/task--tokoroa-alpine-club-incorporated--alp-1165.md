<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1165`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One existing writer, `resolveManualRefundTask#1` (a settlement-money transition, global tier, `INV-LOCK-001`), now also accepts "the member declined it" on an approved appeal's hand-back and posts a different journal entry for it. Order unchanged (`INV-LOCK-002`): `lock(1)`, the booking row, the Payment row, the task's claim, then the journal. No key, lock site or order is added, so the writer index and `advisory-lock-guard.test.ts` gain no site (`INV-LOCK-003`). The member's booking page reads the declined cents inside its existing read-only snapshot.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` needs no key source. The task is read under it and the booking row, and the reversal finds its journal entry by the task's own key (`refund-obligation|hand-back|<task>`), read inside the same transaction, so it cannot reach the card part or another appeal.
- Status-guarded claim and proof that a lost claim runs no side effect: `updateMany where { id, status: OPEN }` precedes the posting in the same transaction. `hand-back-dismiss-reasons.realdb.test.ts` queues Decline and Mark paid on `lock(1)` in both orders on PostgreSQL: the second officer gets 409 "already been closed", posts no batch and writes no audit row. `manual-refund-task.test.ts` proves the same for a lost claim without a database.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6079 (ALP-1117), #6049, #6000 (#5997), #5998, #5986 (ALP-1056), #5953 (ALP-1047), #5949, #5887, #5829, #5788; also #5738 (the four-way Dismiss this extends), #5728 (the reopen's restore, reused unchanged) and #6103 (the nightly refund-debt check, run after each step here). Counterparts: Mark paid, the reopen, "raised in error" and member merge, all raced or replayed against a decline in the two suites above and `member-money-refund-appeal-merge.realdb.test.ts`. No schema change and no new outcome value. Upgrade overlap: a server with #5480 restores an appeal's withdrawn debt when it reopens the task; v0.15.0 has neither that nor `dismissalOutcome`, so it restores nothing. In both cases the new version's next action finishes the reopen (both states tested here). If v0.15.0 also marks the task paid before that, the payment posts unapplied and the nightly money check reports it, which is why `changelog.d/5738-hand-back-deploy.deploy.md` asks officers not to use the answer until the older version has drained. Open pull requests could not be listed from the build sandbox.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

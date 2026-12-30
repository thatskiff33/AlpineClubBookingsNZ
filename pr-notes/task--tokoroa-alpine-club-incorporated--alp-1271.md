<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1271`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the lane-approved plan for Sekreton ALP-1271 (no GitHub issue). Declared for the reader: that plan departs from the brief's WANTED 1, a choice the lane approved on 31 Dec 2026. The sweep never repeats an unfinished payment, even while Xero still knows its key, so `XERO_KEY_REPLAY_MINUTES` is not used in the sweep. In the trial, a repeat at 3 minutes that met a 503 left the row FAILED/503, and the sweep an hour later recorded a second $40.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None added or changed. The credit-release payment sweep (`recordOne`) still takes no lock and opens no transaction, so it joins no tier (`INV-LOCK-001`), has no order to keep (`INV-LOCK-002`) and adds nothing to the register (`INV-LOCK-003`). It now refuses more sends and makes no new kind of write.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable; nothing is locked. The sweep reads the ask's own `XeroSyncOperation` rows each run, before anything is sent.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is added. A RUNNING row up to 15 minutes old may be a live send, so the sweep returns `waiting` with no Xero call and no alert. An older RUNNING row, a PENDING one, or one marked failed returns `held` with no Xero call. `credit-release-unfinished-payment.realdb.test.ts` proves on PostgreSQL that the waiting sweep leaves the row unchanged and that a later sweep then holds it. As on main, two overlapping sweeps are not excluded from each other by a lock.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged PRs on the sweep, `xero-stale-operations.ts`, `xero-operation-error-codes.ts` and `xero-invoice-payments.ts` are #6205, #6153, #6155, #6096, #6072, #6077, #6069, #5769, #5760 and #5547. #6155 (ALP-1198) added the hold for a payment Xero never answered, which this change extends through the existing `endedWithoutAnAnswer`. The counterpart writer is Mark failed and the bulk stale reset (`writeStaleRunningXeroOperationReset`), unchanged: the sweep waits on the same `isStaleRunningXeroOperation` that gates them, so the hold starts when Mark failed becomes available. Open pull requests were not checked: this sandbox has no GitHub API access. No schema change, and code already deployed reads every row this change leaves.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, the named tests seen red, then put back (`R` is `credit-release-unfinished-payment.realdb.test.ts`, `U` is `credit-release-xero-payment.test.ts`):
  - the stale check removed, so a RUNNING row is waited for for ever: 10 red, including `R` "a row the sweep waited for, known by its start time, is held once 15 minutes pass with nobody touching it"
  - the wait removed: 6 red, including `R` "at 3 minutes it waits: nothing is sent and nobody is told"
  - the hold removed: 11 red, including `R` "at 1 hour it is held, one officer alert goes out, and Xero keeps one payment"
  - the `createdAt` fallback removed: 2 red, `R` "a row the sweep waited for, known by only its creation time, is held ..." and `U` "one with no start time ages from its creation ..."
  - `endedWithoutAnAnswer` put back to the single code: 4 red, including `R` "Mark failed does not send it again, and Resolve ends it"

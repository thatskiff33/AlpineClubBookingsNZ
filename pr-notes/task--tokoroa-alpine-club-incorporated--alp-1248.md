<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1248`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement-money writer, unchanged keys: the settle of a card capture keeps global `lock(1)`, then the lodge key (`INV-LOCK-001`, `INV-LOCK-002`). No advisory key, call site or order is added, so the `INV-LOCK-003` registry is unchanged.
  New within the settle: a replayed capture's standing owed-alert marker (one `AlertCooldown` row) is locked until the settle commits. The row order is the capture's "not yet settled" flag, then the marker, the same as the payments cron's promotion. A delivered alert's clear is one autocommit delete that holds no other row, so it can wait for the settle but cannot deadlock with it.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged for the advisory locks. The marker's key is built from the booking id and Stripe payment intent id, which never change, and whether it stands is now decided by the UPDATE that locks it.
- Status-guarded claim and proof that a lost claim runs no side effect: Whichever of the settle and the cron's clear takes the marker row first wins. If the clear wins, the settle's UPDATE matches no row, the replay is `already_paid`, and it writes no marker and sends no alert. If the settle wins, the clear waits for its commit and then removes the marker, and the day's alert cooldown stops a second email. The PostgreSQL cases force both orders.
  Mutation check: restoring `main`'s `duplicate-capture-guard.ts` made the forced ALP-1248 cases in `third-duplicate-capture.realdb.test.ts` fail on PostgreSQL. Clearing after one statement left a marker behind. Clearing after two threw P2025. Restoring the fix made both pass.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on the five production files: #6143, #6112, #6079, #6002, #5983, #5976, #5935, #5829, #5738, #5728. The marker and its writers came from #4318, #5385 and #5388, and their behaviour is kept.
  Open PRs examined on 28 Dec 2026: #6143, #6142, #6138, #6136. Only #6143 also edits `manual-refund-task-reopen.ts`, in the audit metadata and not the marker write. The merge from `main` keeps both its payment task fixtures and the new marker mock. The guide edits in #6143, #6138 and #6136 concern other sections.
  Counterparts read: the alert drain and its promotion, `settleOwedAlert`, the dispute and late-win alert senders. Tests: `third-duplicate-capture.realdb.test.ts`, `settled-capture-order.realdb.test.ts`, `completed-redelivery.realdb.test.ts`, `stripe-dispute-late-win.realdb.test.ts`. Old and new code can run side by side: keys and row shapes are the same.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

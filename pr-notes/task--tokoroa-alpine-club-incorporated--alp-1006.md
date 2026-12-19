<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1006`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Pre-persisted card refund row settle (appeal, cancellation, booking edit) and the recovery runner's success mark. Lock-free single-row compare-and-sets (`INV-LOCK-001`); no advisory key added or moved, no order change (`INV-LOCK-002`, `INV-LOCK-003`); `advisory-lock-guard` unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: The row's idempotency key, built once per door (`closeDoorRow`); the close is fenced on the plan the door sent (`sentPlanRowWhere`), the runner's mark on the plan it sent from (`onPlanWhere`), its close on its own claim.
- Status-guarded claim and proof that a lost claim runs no side effect: The door's close is `status != SUCCEEDED` plus the sent plan; a lost close writes no REFUNDED event (cancel close and event commit in one transaction, `closeRefundRowRecordingEvent`) and is read back (`reportLostPrePersistedClose`). Proven by `door-card-refund-attribution.realdb.test.ts` (runner marks and closes first; the door's close writes nothing; one event) and `appeal-card-refund-in-flight-cap.realdb.test.ts` (L4).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open #5889-#5894 do not touch these files. Last merged in the area: #5887 #5829 #5799 #5793 #5788 #5650 #5609 #5574 #5382 #5385. Counterparts: `card-refund-failed-later.ts` (plan-fenced re-plan of tried rows), "Paid another way" (plan-fenced claim), the reaper, the resend preflight. Deploy window: an old runner still closes these rows unmarked (the #5887 limit, now also for cancel and edit); an old door's close on a plan a new runner marked loses its compare-and-set and is read back.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

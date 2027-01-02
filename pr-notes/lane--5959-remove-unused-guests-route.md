<!-- #5308: this pull request's notes file, named from its head ref
     `lane/5959-remove-unused-guests-route`. `verify` reads it only for a section
     the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One booking-money writer goes: the guest-add route, which held global `pg_advisory_xact_lock(1)` and then the lodge key (`INV-LOCK-001` tier, `INV-LOCK-002` order). No lock, key or order is added. Guests are added by `modifyBookingBatch`, whose locks are unchanged: global, then lodge through `acquireLodgeCapacityLock`. The route's entries leave the lock inventory and the writer index (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Edit Booking reads only the booking's `lodgeId` before its lodge lock, and re-reads the whole booking under both.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The one new step, the family notice, runs after the commit beside the member-guest notice, so a save that rolled back tells nobody. A notice that fails is logged and does not fail the save.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged on the route: #6266, #6251, #6230, #6202, #6193, #6156, #6086, #6078, #6042, #5927. On `modifyBookingBatch`: #6280, #6238, #6262, #6251, #6230, #6221, #6208, #6225, #6202, #6193. The route's rules were compared with Edit Booking as it stands on `main`, rule by rule, not PR by PR: the one rule missing there was the family notice, added here. One detail is not carried over: Edit Booking's audit entry counts the guests added and does not name them. The booking's own history names them. #6280 (ALP-1442) is the base. #6283 merged to `main` after this branch was cut and edits some of the same documents. An old release still running during a deploy serves the old route; it writes the same rows as before, and no screen calls it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

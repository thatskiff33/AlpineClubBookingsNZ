<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1164`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Group settlement clean-up, Tier 2 `pg_advisory_xact_lock(1)` (`INV-LOCK-001`), then each joiner's lodge key in sorted order through `acquireLodgeCapacityLock` (`INV-LOCK-002`), both as before. No lock site, key or order is added, so the registry (`INV-LOCK-003`) is unchanged. The one new write is the trigger `Booking_stamp_group_place_since`, which sets a column on the row the statement is already writing. It takes no lock and reads no other row.
- Immutable pre-lock key source and mutable under-lock re-read: The group's organiser booking id is the immutable key, as before. Under `lock(1)` the clean-up re-reads each joiner's `groupPlaceSince` (and `updatedAt`, used when the column is empty) before it releases or cancels anyone. Its one read of the latest claim before the lock can only skip a group, never release one.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: one guarded `updateMany` per joiner, and one that matches nothing frees no bed and sends nothing. A claim that gets the lock first moves the joiner's status, so the trigger stamps it in that same statement and the clean-up reads the new time. Proven on real PostgreSQL by the ALP-1126, ALP-1144 and ALP-1164 cases in `group-settlement-invoice-binding-races.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the three source files: #6098, #6089, #5927, #5175, #4063, #3715, #3593, #3480, #3231, #3216. #6089 and #6098 set the rules this change times: which claims are released, each joiner's own window, and the two hours after a press. Those rules and their locks are kept, and only the time they read is different. #3715 decides when a group with a bank transfer invoice is held instead, which this leaves alone. The other seven change no timing rule. #6088, merged while this branch was open, writes no booking. Counterpart writers that move a joiner (the join, the claim, the release, an officer's approval, an officer's capacity hold, an edit, a waitlist offer) are unchanged, because the trigger covers them all. The capacity hold route takes only the lodge key, not `lock(1)`, so a hold that commits after the clean-up has read the joiners and before it writes is not seen, and that joiner is cancelled and the hold cleared. That gap is on `main` already, is not widened here, and is filed as ALP-1190. During a deploy the old version never names the column, and its own saves are stamped by the same trigger. Open pull requests could not be listed from this workspace, so check that no other open one adds a migration at or after `20270115050000`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

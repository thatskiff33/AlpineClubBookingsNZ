<!-- ALP-1219: this pull request's notes file, named from its head ref
     `lane/alp-1219`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: guest removal, the batch booking edit, and the end of a declined or lapsed member-guest request. Their tier (`INV-LOCK-001`) and order (`INV-LOCK-002`: global `pg_advisory_xact_lock(1)`, then lodge, then member) are unchanged, and no key or lock site is added (`INV-LOCK-003`). Each edit now starts the existing offer pass (`processWaitlistForDates`) after its commit, last, in a `finally`: the edit's own payment steps take `lock(1)` before it, and a step that throws does not lose it. A linked date move finishes one booking's steps before the next, so the first booking's pass can still come before the second booking's payment steps. The pass takes `lock(1)` and the sorted lodge keys in a transaction of its own, so it never waits on a key its own edit still holds.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The one new statement is a plain read of the edited booking, last in the edit's transaction and under the locks it already holds. It is compared with the booking as the edit read it under those same locks: a booking that held beds before the edit frees a night only by needing fewer beds on it, so an edit that only costs it its hold frees none.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The pass starts only from a committed result that names freed nights. A refused or replayed removal throws before it returns one, and a caller's transaction that rolls back never runs the after-commit step; a consent answer that lost the race is `ALREADY_RESOLVED`, which returns before the pass.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on these files and `waitlist.ts` are #6128, #6124, #6078, #6042, #5927, #5794, #5788, #5783, #5650 and #5637. #6128 and #6124 set the pass's lodge keys and closed-lodge rule, which this change calls as they are. #6078 made a saved edit survive a failure after commit; the pass is not awaited and only logs. Counterpart callers are `booking-cancel.ts` and `booking-date-modification-service.ts`, whose after-commit pattern this follows. The open pull requests on 28 December 2026 are #6146 (CI jobs and race test files) and #6147 (the booking wizard page); neither touches a file here. `booking-edit-waitlist-pass.realdb.test.ts` runs each edit and the real pass on PostgreSQL.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Every edit that can free a bed, and whether it starts an offer pass:

- Starts one now, and did not before: a guest removed by the owner, an officer or the guest themselves (the guest DELETE route); any batch edit that frees a night, whether it removes a guest, cuts a guest's nights or shortens or moves the stay, including the edits an exception approval, a change request or a linked date move makes through that service; a member guest's decline; and a member guest's request that lapses.
- Started one already, unchanged: a change of dates and an officer's date shift (they pass the whole old stay), every cancellation, an unpaid or bumped booking that loses its place, a stranded booking returned to the waitlist, and a lapsed offer.
- Frees nothing, so starts none: a name change, a guest swapped for another on the same nights, an added guest or night, an accepted member guest, and any edit to a booking that holds no beds.
- Frees beds and still starts none, left alone as out of scope and listed in the waitlist guide: releasing an admin capacity hold or a whole-lodge hold, a quote that lapses or is cancelled by the requester, a request approved for fewer people than were held, a policy-exception hold that ends, and a custodian's bed given up.
- No path moves a booking to another lodge.

Limits:

- An edit can move an approved, unpaid request booking to a status that holds no bed. That is an older fault with its own task. This change does not offer those beds, but a pass started by something else still can.
- Removing a guest who is also the lodge's custodian that night can start a pass that finds no bed. It makes no false offer, because the pass counts the custodian's bed itself.
- The date-change and date-shift paths still send the whole old stay. Bringing them to the same rule has its own task.
- The pass is lost if the process stops between the commit and the last after-commit step, as on the date-change path.

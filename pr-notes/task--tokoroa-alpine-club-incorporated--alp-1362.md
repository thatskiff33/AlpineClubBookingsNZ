## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: the officer's review approval, now also for a waitlist stay whose review opened without parking it. It runs the path parked stays already run, in the same transaction: global `lock(1)`, the immutable lodge key, the guarded review claim, the booking's promo rows, then the member's credit ledger when credit goes back (`INV-LOCK-001`, `INV-LOCK-002`). No lock site, key or order is added (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the lodge id, which never changes, is read before the transaction. The booking, its review, guests, price and payment are re-read under both locks, and that row decides whether nights come off. The club's time zone and the ledger posting context are still read before the transaction (`INV-LOCK-004`).
- Status-guarded claim and proof that a lost claim runs no side effect: the review claim is guarded on a PENDING review and the status just read. Booking a stay with nothing to pay is a second `updateMany` guarded on the status it kept; a lost one throws, so everything rolls back. The unit case "posts nothing when something else changed the booking first" covers it. The no-bed refusal is proved on PostgreSQL to change nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on the approval, its route, the lifecycle settle and the accepted price are #6236, #6230, #6210, #6215, #6202, #6193, #6188, #6159, #5977 and #5788. #6202 made the self-removal door leave such a booking unparked; #6193 takes the nights off a parked stay; #6236 shares the same settle. None of their locks or claims changes. The pay doors still refuse the booking while its review is open. Of the eight other open pull requests on 1 Jan 2027, only #6249 edits this route: it changes when the officer must give a reason, before the review claim, and no lock or claim. None edits the approval module or the lifecycle settle.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

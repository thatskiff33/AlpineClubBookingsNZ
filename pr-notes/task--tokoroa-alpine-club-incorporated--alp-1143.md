<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1143`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. Recorded for review, not an owner decision: four small additions, none of which adds a table, a money path, a provider call or a rule. Both approval messages say so when the check for overlapping bookings itself fails, which before read the same as "nothing overlaps". The whole-lodge hold control on a booking uses the shared sentence in place of its own copy. The approval answer, which AI app connections also read, gains `manualInvoiceReason`, which is how the page learns whether Xero was off or unreadable. And to stay inside the file and function size limits, the check for overlapping bookings, the two manual-invoice email senders and those emails' registry entries moved to files of their own.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The two settings reads stay where they were: the school approval's runs after its commit and the member approval's runs before its transaction opens, neither with a lock held. Both approvals keep their tier (`INV-LOCK-001`), their global -> lodge -> member order and per-lodge key (`INV-LOCK-002`) and their registered sites (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged; no statement inside either transaction is edited.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The manual-invoice email, the overlap check and the audits still run only for the call whose conversion committed; an approval pressed again replays without them.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6085, #6082, #5927, #5788, #5783, #5555, #5457, #5428, #5175 and #5114 are the last ten merges on `src/lib/school-booking-request.ts`; none is contradicted, because no transaction, state change or outbox step moves. The check for overlapping bookings still runs after each commit and outside the locks; it only moved to one shared function. #6085 made the school's read after the commit safe to fail; the shared reader keeps that, since it never throws. Tests: `school-booking-request`, `advisory-lock-guard`, `advisory-lock-isolation-census`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

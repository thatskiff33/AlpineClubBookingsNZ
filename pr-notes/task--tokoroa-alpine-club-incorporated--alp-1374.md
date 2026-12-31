<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1374`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new writer, key or order. `checkBedsForHeldParty` only reads, twice, inside the approval's own transaction, which already holds global `pg_advisory_xact_lock(1)` and then the lodge key from `acquireLodgeCapacityLock` (`INV-LOCK-001`, `INV-LOCK-002`). An officer's overbooking and a whole-lodge hold take the same lodge key, so neither lands between the two counts or before the write. No `lock(1)` site is added, so `INV-LOCK-003` has nothing to register. `docs/CONCURRENCY_AND_LOCKING.md` said a school approval with no held beds takes the lodge key alone; the code already took global then lodge, so the text is corrected.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The held booking's immutable `lodgeId` is read before the locks; the request, the hold and both counts are read after them.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The request's version-guarded claim and the hold's `AWAITING_REVIEW` claim stay as they were. A refusal rolls the whole transaction back: the refused PostgreSQL cases find the request in its old status and the hold still `AWAITING_REVIEW` with its old party.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the two approval files, with the bed rule they sit beside: #6228, #6189, #6184, #6176, #6092, #6085, #6082, #5927, #5788, #5783. Counterpart read: #6228 (ALP-1288, a booking that holds its beds may pay); its rule answers for a whole booking and cannot see a party grow, so it is not reused here. On 31 December 2026 no other branch on GitHub changed the booking request, school approval or capacity files. No schema or migration. During a blue/green deploy the old version keeps its old refusal until it stops.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence (ALP-1374), each change undone once and the named tests seen red. "PostgreSQL" is `held-request-approval.realdb.test.ts`.

- Whole-lodge test removed: PostgreSQL, "a larger party is refused, room or not, while another party holds the whole lodge" and "is refused, room or not, once the link is dropped while another party holds the whole lodge"; `held-party-bed-check.test.ts`, one case.
- Comparison with today's count removed: 11 PostgreSQL cases and five unit cases.
- Comparison turned round: 17 PostgreSQL cases and 11 unit cases.
- Public approval put back to the plain count: five PostgreSQL cases, and `booking-request.test.ts` "converts on a lodge others were overbooked onto, when the party takes no more beds than are held (ALP-1374)".
- School approval put back to the plain count: six PostgreSQL cases, and `school-booking-request.test.ts` "approves the held-reuse branch on a lodge others were overbooked onto, when the party takes no more beds than are held (ALP-1374)".
- A held school party checked against the lodge's total bed count first, as before: three PostgreSQL cases, the ones where the bed count was cut.
- Suite taken off the kept-change list: `held-request-approval-realdb-wiring.test.ts`.

The bed-count mutation was run on the suite's final 25 cases, the others on the 22 it had
before. The three added cases came from an independent review of `050d90a371` (capacity, locks
and `INV-SSOT`), which found that gap and two errors in the docs, all fixed here, and no fault
in the comparison or the locks. A second review read the whole branch, that fix included, and
changed only a comment.

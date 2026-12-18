<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-943`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The two touched files sit on sensitive paths, but the change in each replaces a read-only condition with a call to a new pure function; no writer, transaction, lock, provider call, schema or state machine is added or changed.
- Immutable pre-lock key source and mutable under-lock re-read: Not applicable; nothing is locked or written. Both call sites read `uncoveredCents` and `resolvedInXeroCents` from the gap `readRefundCreditNoteGap` already returned, outside any transaction, as before.
- Status-guarded claim and proof that a lost claim runs no side effect: Not applicable; there is no claim and no side effect. `getRefundsMissingXeroCreditNotes` lists the same payments as before (`refundNoteGapStanding(gap) !== "note-pending"` is `uncoveredCents <= 0`), so the nightly self-heal that reads the list queues exactly what it queued before; the 7 PostgreSQL suites over that list pass unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last 10 merged PRs touching the two files are #5769, #5746, #5571, #5336, #5384, #5333, #5167, #5153, #5077 and #5034; #5760 and #5304 changed what counts as note-eligible cash beside them. They changed what the gap measures and who writes refund notes; this PR leaves `readRefundCreditNoteGap` and every writer as they left them and changes only how two readers interpret its result. The other open PRs when this was reviewed are #5858, #5855 and #5829; each head was diffed against `main` and none touches a file changed here. #5829 changes refund-request and manual-refund-task writers, and none of the files it changes reads the refund-note gap or either reader changed here.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

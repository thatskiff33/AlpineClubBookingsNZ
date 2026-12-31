<!-- ALP-1311: this pull request's notes file, named from its head ref.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A, browser code only: the booking editor now sends the right nights to the same quote and save routes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A
- Status-guarded claim and proof that a lost claim runs no side effect: N/A
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A, no server file changed. #6183 (ALP-1244) fixed the same fault on the page that makes a new booking.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

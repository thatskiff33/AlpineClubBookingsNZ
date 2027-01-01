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
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Editor history #6230, #6094, #6068, #6056, #6042, #5833, #5754, #5634, #5570, #5510. No server writer, lock tier, order or registration changes (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003). The panel tests compare quote and save requests. Open PRs read 2 January 2027: #6238 changes the price summary card and the quote route, and #6254 changes `docs/invariants/booking-modifications.md`; neither changes a source file this PR changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

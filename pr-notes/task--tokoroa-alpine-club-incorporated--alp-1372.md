<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1372`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Wording only: two reads select one more column or relation, and no write, transaction or lock changes (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003` have nothing to classify).
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A for writers. Last ten merged on these files: #6241, #6230, #6221, #6219, #6215, #6214, #6211, #6202, #6194, #6193. #6219 (ALP-1364) decides which bookings the board badges, and that is unchanged. #6241 (ALP-1385) decides when a hold waits on its non-members, which the "Payment on hold" note still reads. `isSplitGuestChild` answers as before for the payment-link route, the link issuer and the officer's email copy.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence. Each line was changed alone, seen red, then put back, over the five suites this change edits (55 tests):

- Code before the fix, with these tests: 17 red, covering all five reported faults.
- Banner decided by the parent link alone: 10 red; ignoring the status: 6 red; never shown: 1 red.
- Shared rule without the join row: 6 red; without the status: 10 red.
- Member half counting paid guests as provisional: 1 red; its guest section listing unpaid halves only: 1 red.
- My Bookings label from any linked booking: 3 red; the guests' half always provisional: 2 red; a settled half not nested: 3 red.
- "Payment on hold" hidden from every linked booking: 1 red; shown to a split half beside its banner: 1 red.
- Board badge ignoring whether the beds are held: 2 red.

Added in review: the member booking's "Your non-member guests" card also said no beds are reserved for guests already paid for. Each line changed alone, over three suites (33 tests):

- The card's "no beds" wording for any live guest: 3 red; for a party part paid and part waiting: 1 red.
- The card's link always "provisional": 3 red; the page calling every guest half provisional: 1 red.

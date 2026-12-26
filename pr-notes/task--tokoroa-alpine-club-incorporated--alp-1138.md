<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1138`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock key, tier or order changes (`INV-LOCK-001`, `INV-LOCK-002`), and no site to register (`INV-LOCK-003`). The change rewords an error that existing writers already throw: the add-guest route, the date change, the batch edit, and the two approvals that run the batch edit (a policy exception, and a change request on a finished stay).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Every catch inside a transaction still throws, so the transaction still rolls back; only the class or the words of what it throws differ. The routes answer it outside the transaction.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The three saves price inside their transaction, before the first write to the booking, its guests or its money. The new route tests check that no create, update or delete reached the transaction on any of them.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on these files: #6082, #6078, #6051, #6042, #6032, #5977, #5927, #5833, #5821, #5794, #5788, #5783, #5650. #6082 (ALP-1101) made the shared sentences and the response helper this change reuses, and its new-booking approval now shares one mapping with the approval of an edit. #6042 changed the payment request a silent edit sends and #5788 how an edit gives credit back; both run after pricing, so a refused edit reaches neither. #5977 changed the refundable cash an edit works from, not its refusals. #5794 refuses a save during a role preview at the session check, before any pricing. #5833 and #5821 changed how a guest's stay range is derived, which is untouched here. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

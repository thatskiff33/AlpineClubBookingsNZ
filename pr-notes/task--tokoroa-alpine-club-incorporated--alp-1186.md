<!-- ALP-1186 and ALP-1234: this pull request's notes file, named from its head
     ref `task/tokoroa-alpine-club-incorporated/alp-1186`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Nothing here writes to the database. Two pages read the answers of two existing checks; no route changes and no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken. The free-bed count is still advisory, and the create still checks capacity again under the lodge lock.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim. In the browser, a late answer to an older choice of dates still changes nothing, now for refusals too.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the booking wizard and the two check routes are #6137, #6126, #6108, #6107, #6105, #6099, #6094, #6080, #6061 and #6043. #6099 (a late answer stays off a newer choice) keeps its tests, with late refusals added. #6107 and #6126 (the booking desk stays on the dates) keep their tests and now share their wording with the wizard. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

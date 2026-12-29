<!-- ALP-1247: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1247`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no writer and no lock key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Nothing here writes to the database; `src/lib/booking-wizard-work.ts` reads and writes the browser tab's own storage. The member booking page waits for the work kept in the browser tab before it offers dates. No site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: no lock is taken, so there is no key and no re-read. The create route still decides capacity, price and rules itself.
- Status-guarded claim and proof that a lost claim runs no side effect: no status changes and nothing is claimed. The kept key of an unanswered create press is still taken over (`INV-PAY-182`), and a press made before a late sign-in answer now keeps its own key.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the member booking page are #6183, #6150, #6147, #6144, #6137, #6108, #6105, #6099, #6094 and #6080. #6144 (dates chosen before the check on return outrank the kept ones) closed the later half of this window, and its tests are unchanged and pass. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

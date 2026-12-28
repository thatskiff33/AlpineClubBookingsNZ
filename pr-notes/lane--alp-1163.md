<!-- ALP-1163: this pull request's notes file, named from its head ref
     `lane/alp-1163`. `verify` reads it only for a section the description
     lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no writer and no lock key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). Only what the Book a Stay page shows, and when its buttons are live, changes. What a press sends, and the key it sends (`INV-PAY-182`), stay as they were. No route, query or writer changes, and no site is added to the lock register.
- Immutable pre-lock key source and mutable under-lock re-read: no lock is taken, so there is no key and no re-read. The create route still decides capacity, price and rules itself.
- Status-guarded claim and proof that a lost claim runs no side effect: no status changes and nothing is claimed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the Book a Stay page, the booking desk and `use-booking-price.ts` are #6144, #6137, #6108, #6107, #6105, #6099, #6095, #6094, #6087 and #6080. #6087 (ALP-1134) and #6095 (ALP-1146) wrote the booking desk's words for a late answer, which move to `src/lib/late-booking-answer.ts` unchanged and are now used by both pages. #6099 (ALP-1132) made `watchQuote` the one test of a late answer, and this change adds no second one. #6145 has merged since the branch was cut (`main` is `6afce6e3ed`); it touches no file here, so `main` was not merged in. `joinNames` moves unchanged from `promo-cap-coverage.ts` to `src/lib/join-names.ts`; the promotion sentences built from it are the same. #6136 has merged too and touches no file here. The one open pull request on 28 December 2026, #6146, changes CI jobs and race test files, none of them here. No counterpart writer changes
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

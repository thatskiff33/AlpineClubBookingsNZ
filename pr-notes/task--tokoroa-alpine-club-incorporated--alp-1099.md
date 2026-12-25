<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1099`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. No transaction body is edited: every writer behind these doors keeps its tier (`INV-LOCK-001`), its global -> lodge -> member order and per-lodge key (`INV-LOCK-002`) and its registered site (`INV-LOCK-003`). Only steps that already ran after the commit, with no lock held, move into `src/lib/booking-guest-notices.ts`.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Where a door matches its guests to saved rows inside its transaction, that match stays there, because a throw then rolls the change back and "failed" is true.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is added, moved or removed, and each notice is still sent only by the caller whose change committed. The quote hold's and the quote cancel's audit entries now go in before their notices instead of after them; all four steps already ran after the commit.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6061, #6051, #6042, #6043, #6034, #5927, #5833, #5788, #5794 and #5783 are the last ten merges on these files; none is contradicted, because no transaction, state change or outbox step moves. #6043 and #6051 put the create route's and the copy's notice inside one `try`; this gives every door that same one, and their tests still pass. Open on 26 Dec 2026: #6049, #6072 and #6074, and #6076 merged that day; none touches these files. Tests: `booking-guest-notices`, `member-guest-add-call-sites`, `guests-add-notify-choice`, `guest-removal-minors-alert-route`, `batch-modify-payment`, `booking-request`, `booking-request-quotes`, `school-booking-request`, `booking-exception-approval`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

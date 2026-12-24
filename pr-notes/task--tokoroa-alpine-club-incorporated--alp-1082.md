<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1082`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. The booking create, draft and waitlist writers keep their transactions, their tier (`INV-LOCK-001`), their global -> lodge -> member order and per-lodge key (`INV-LOCK-002`) and their registered sites (`INV-LOCK-003`). Every edit in `booking-create.ts`, `api/bookings/route.ts` and `booking-create-connection.ts` runs after the commit, with no lock held.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The member read this moves into a catch runs after the commit and only feeds an email.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged; no claim is added, moved or removed. For a waitlisted booking the audit row and booking event now run before the member read and the emails, so a failed read cannot lose them. Both already ran after the commit.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6034, #5927, #5788, #5794, #5547, #5555, #5456, #5457, #5322 and #5447 are the last ten merges on these files; none is contradicted, because no transaction, state change or outbox step moves. #6041 (merged since) changed `refused-write.ts`; its new fields are not used here. Limit: open PRs could not be listed from this sandbox. Tests: `booking-create-past-dates`, `issue-2265-draft-save-persists-election`, `waitlist-create-lodge-position`, `create-transaction-contention`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

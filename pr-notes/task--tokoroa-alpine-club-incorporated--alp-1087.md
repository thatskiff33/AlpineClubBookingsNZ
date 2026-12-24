<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1087`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One existing writer, `POST /api/bookings/[id]/confirm-draft` (DRAFT to PAID at $0). Its locks are unchanged: global `pg_advisory_xact_lock(1)` (INV-LOCK-001), then `acquireLodgeCapacityLock` for the booking's lodge (INV-LOCK-002). No key, writer or order is added, so the writer index needs no new row (INV-LOCK-003). Only the type of error the under-lock checks throw, and the reply built from it after rollback, change.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The lodge id is read under the global lock to pick the lodge key, and the booking and its guest nights are read again after both locks. `draftConfirmationRefusal` judges that second read, not the first.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The check under the global lock is the claim; every refusal throws before the first write, so the transaction rolls back and the hosting settlement, email and Xero queue steps after it never run. `issue-2266-draft-review-doors.test.ts` asserts nothing written and nothing sent for each refusal.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges to the route: #5927, #5794, #5547, #5555, #5322, #5461, #5175, #4739, #3921, #3608. #4739 added the under-lock price check and ledger posting, both kept. To the contact picker: #6041, #1845, #1304. Counterpart tests run: `subscription-lockout-call-sites`, `adult-member-hosting-call-sites`, `adult-member-hosting-retry-boundaries`. Open PRs on 25 Dec 2026: #6047 and #6045, neither touching these files or `src/lib/capacity.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

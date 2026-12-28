<!-- ALP-1218: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1218`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: two existing settlement writers, the officer's reopen of a dismissed money task and the inbound settle of a later bank transfer. Orders are as before (`INV-LOCK-001`, `INV-LOCK-002`): the reopen takes `lock(1)`, then the booking and Payment rows; the settle holds `lock(1)`, the lodge key, the owner's credit key and the Payment row. No new key, order or row lock. Each gains reads, and the reopen writes one more key, `requestTook`, on the audit entry it already wrote. Both are named in `docs/CONCURRENCY_AND_LOCKING.md` and `advisory-lock-guard.test.ts` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant key. The payment's tasks and their reopen entries are read after it, in the same transaction. Every writer of a reopen entry holds `lock(1)`, so two put-backs on one payment cannot both record the same cents.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The reopen's `updateMany` on the DISMISSED status still comes first, and a lost claim throws before the new reads and the audit entry.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the four changed modules are #6112, #6100, #6079, #6002, #5983, #5976, #5935, #5829, #5738 and #5728. #6112 (a transfer that never arrived) and #5829 (a put-back for less) set the rules this one builds on; #6002, #5983 and #5976 set the cap a put-back is measured against, which is not changed. #6121 (ALP-1167), merged since and in this branch, changes other entries of `payment-and-settlement.md`, and so do the open branches ALP-1179 and ALP-1205; none of them touches the four modules. #6128 (ALP-1211), also merged since and in this branch, changes other entries of `CONCURRENCY_AND_LOCKING.md`, `STATE_MACHINES.md` and `advisory-lock-guard.test.ts`, and #6144 (ALP-1186) changes the booking wizard only. The real-database suites of these counterparts were run again. An older server ignores the new audit key, and its own put-backs carry none, so their lowered part is owed again as today until a later put-back names it. It can also raise a named part again; the next transfer is then measured against that task too, so the total raised stays right, except for a while where that task is then closed as never arrived: until the mistyped payment leaves the Xero invoice, the next transfer can be owed less by the named part
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

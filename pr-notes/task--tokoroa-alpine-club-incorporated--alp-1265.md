<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1265`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: A member's own notice receipt (`NoticeReadReceipt`), outside every lock tier in `INV-LOCK-001`: no booking, capacity, settlement, credit or member lifecycle row is written, and the audience check only reads member rows. No advisory key, lock order or transaction is added, so `INV-LOCK-002` has nothing to order and the `INV-LOCK-003` registry is unchanged.
  The two request writers are the open route and the acknowledge route. Both add the row through `ensureNoticeReceipt`, one `INSERT ... ON CONFLICT DO NOTHING` on the unique `(noticeId, memberId)`. It replaces an `upsert` with an empty `update`, which Prisma sends as a SELECT and then an INSERT.
  Member merge is the third writer. It drops or moves the duplicate member's receipts in its own transaction, under its own keys, which these routes do not take. An insert that meets merge's uncommitted move waits, then skips, where the old one failed. A receipt the kept member adds between merge's read and its move still fails the merge on the unique key, as before (follow-up: ALP-1299).
- Immutable pre-lock key source and mutable under-lock re-read: No advisory lock. The row's key is the notice id from the path and the signed-in member's id, and neither changes. No receipt is read first and then trusted. The audience check is read once before the write, as before. The insert settles whether the row exists, and the update's own `WHERE` settles whether it is already acknowledged.
- Status-guarded claim and proof that a lost claim runs no side effect: The acknowledgement is an `updateMany` guarded by `acknowledgedAt: null`, unchanged. A request that loses the insert adds nothing and keeps the first open time. One that loses the update matches no row and keeps the first acknowledgement time. Neither route has another side effect.
  `notice-receipt-races.realdb.test.ts` holds one request just before its write, runs the other to its end, then lets the first go, on PostgreSQL. On the old code its four cases for a notice never opened before failed with P2002; all nine pass now.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The notices routes were last changed by #5430, #5286 and #2238. Last ten merges on all the files touched, which `kept-change-realdb.sh` dominates: #6154, #6159, #6158, #6121, #6112, #6116, #6115, #6101, #6100, #6096. None changes a lock, transaction or state these routes use.
  Open PRs examined on 29 Dec 2026: #6162, #6155, #6153, #6152. None touches a notices file. #6152 also adds to the suite list in `kept-change-realdb.sh`, so whichever merges second may need both entries kept.
  Old and new code can run side by side: the row and its unique key are the same.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

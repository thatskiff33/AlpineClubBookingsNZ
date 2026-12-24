<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1064`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new writer, `markSpareCardRefundVoidsOnPayment` (`src/lib/card-refund-void-scan.ts`), in the global cohort (`INV-LOCK-001`): `pg_advisory_xact_lock(1)`, then the Payment row (`lockPaymentForRefundedTotal`), then each voided note's link row last, `FOR UPDATE NOWAIT` (`INV-LOCK-002`).
  It runs only in the nightly credit check, one short transaction per payment, and moves no money: it marks a voided
  note the payment's other notes already cover, so that note never holds back a later refund. It is registered as
  `markSpareCardRefundVoidsOnPayment#1` (`INV-LOCK-003`), and `advisory-lock-guard.test.ts` lists it. There is no new
  key and no lodge or member key. The enqueue, the note's own run, the nightly check and an officer's Retry take no new
  lock: they read the hold with plain reads, after the coverage they already read.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from an unlocked list of voided card notes; the gap, the hold, a resolve within the last hour and each link's marker are all read again under the locks.
  A note is marked only over the marker it was decided on. Nothing is marked within an hour of an officer resolving a
  refund note by hand, because `withdrawResolveRecordingRefundNote` can still take that cover away and a spare is never
  unmarked.
- Status-guarded claim and proof that a lost claim runs no side effect: The marker write (`writeBankRefundVoidMarker`) claims the link only while its marker is unchanged; a busy link (55P03) rolls that payment back with nothing written, and the next night tries again.
  The note's run keeps its existing RUNNING claim and re-reads the hold at execution. A held row closes CANCELLED with
  `skippedAwaitingOfficer` before any Xero call. Proved on real PostgreSQL by `card-refund-void-hold.realdb.test.ts`
  and `card-refund-void-queued-note.realdb.test.ts`: a busy link, a refund committing while the marking waits, a void
  landing between the run's two reads, and a void landing after a Retry was queued.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on the subsystem: #6024, #6008, #5834, #5841, #5831, #5824, #5769, #5761, #5734, #5737, #5722. Open: #6025 (ALP-958).
  #6008 made bank-transfer card notes ask an officer; this change shares its marker writer and its voided-note reading
  rather than adding a second. #6025 changes `xero-operation-outbox.ts` too; it had not merged when this branch last
  took `main`, and whichever lands second merges `main` in. Counterpart writers: officers' resolves
  (`claimResolveRecordingRefundNote`, `withdrawResolveRecordingRefundNote`) and every refunded-total writer, all of
  which take `lock(1)` or the Payment row first. Old and new releases side by side: an older worker can still raise one
  replacement during the overlap, and the next nightly run then marks that void spare; a row an older release queued is
  held by the new run. Guide: `docs/CONCURRENCY_AND_LOCKING.md`, "Marking a voided card refund note spare (#6010)".
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

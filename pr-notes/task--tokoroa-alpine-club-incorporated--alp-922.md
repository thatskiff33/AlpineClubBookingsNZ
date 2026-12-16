<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-922`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- From the approved plan, each a lane choice on review round 1 of #5841 (independent money review at 30551e3a96), not an owner decision:
  - `refundNoteIdSetsOf` is exported from `src/lib/xero-refund-note-status.ts` and imported by `src/lib/xero-booking-repair-object-resolution.ts`, not only used inside its own module. Reason: classify's active-links per-refund set must come from the same builder as the adoption's, so the two cannot drift (`INV-SSOT-002`).
  - The payment's refund note is resolved twice, in `resolvePaymentRefundCreditNotes` in `src/lib/xero-booking-repair-object-resolution.ts`, rather than once in `src/lib/xero-booking-repair-classify.ts`. Reason: resolving it once from the all-links set changed main's amount, clearing and missing-note verdicts (a new `QUEUE_REFUND_CREDIT_NOTE` at 30551e3a96); the second resolution keeps those exactly as on main, and moving both out of classify kept the change within its size ratchet.
  - The per-refund set is keyed per payment (`perDeltaByPaymentId`), not pooled across the loaded payments. Reason: per-refund is a mark on one payment's link; a pooled set wrongly withheld the backfill from a second payment linking the same note plainly, which the adoption (reading that payment's links only) accepts.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: none changed. The booking repair's classify step and loader are read-only: no new lock, advisory key, transaction or write (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003 unaffected). The one writer they feed, the field backfill through `adoptExistingRefundNote` (#5831, ALP-917), keeps its Payment row lock and order.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The adoption still re-reads the pointer under the Payment row and re-judges the note with `mayRecordAsCanonicalRefundNote`; the plan now offers only notes that judgement would accept, from the same set builder over the same payment's links.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. A refused adoption still writes nothing and is reported `skipped`; only its message changed. Covered by the ALP-917 unit case in `xero-booking-repair.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5831 (ALP-917) routed the backfill through the adoption and exposed this drift; #5837 (ALP-923) merged to main first (708bbaf2d5); this branch's merge of main at 52ef818d73 brought it in with no conflict (each of this branch's merge trees equals `git merge-tree`'s result), and it reaches `refundNoteIdSetsOf` through `neverCanonicalRefundNoteIds` (via `refundNoteIdSets`). `advisory-lock-guard.test.ts` passes unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

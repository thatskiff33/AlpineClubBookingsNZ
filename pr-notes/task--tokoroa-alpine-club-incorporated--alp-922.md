<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-922`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None. Built to the approved Sekreton ALP-922 plan, revision 3, which records review round 1's narrowing (the all-links per-refund set reaches only the field backfill offer and the conflict decision, and is kept per payment). #5837 (ALP-923) had not merged when this round merged main (8d1275f912), so this PR lands first; #5837's `neverCanonicalRefundNoteIds` reaches the one builder, `refundNoteIdSetsOf`, through `refundNoteIdSets`, with no conflict in either order.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: none changed. The booking repair's classify step and loader are read-only: no new lock, advisory key, transaction or write (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003 unaffected). The one writer they feed, the field backfill through `adoptExistingRefundNote` (#5831, ALP-917), keeps its Payment row lock and order.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The adoption still re-reads the pointer under the Payment row and re-judges the note with `mayRecordAsCanonicalRefundNote`; the plan now offers only notes that judgement would accept, from the same set builder over the same payment's links.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. A refused adoption still writes nothing and is reported `skipped`; only its message changed. Covered by the ALP-917 unit case in `xero-booking-repair.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5831 (ALP-917) routed the backfill through the adoption and exposed this drift; #5837 (ALP-923, open) reaches `refundNoteIdSetsOf` through `neverCanonicalRefundNoteIds`. `advisory-lock-guard.test.ts` passes unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

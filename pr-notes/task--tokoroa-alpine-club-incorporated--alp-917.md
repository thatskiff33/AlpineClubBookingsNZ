<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-917`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved Sekreton ALP-917 plan. One review refinement inside it: the under-row pointer check also accepts a pointer released to null meanwhile (Opus review finding 1), proved on real PostgreSQL.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Payment.xeroRefundCreditNoteId adopters (create builder existing-note branch, inbound credit-note sync, outbox "already linked" repoint, booking repair field backfill). Payment row via `lockPaymentForRefundedTotal` (FOR NO KEY UPDATE, the strength the replaced plain UPDATE took), then the link write after (#4200 order, INV-LOCK-002). No advisory key added (INV-LOCK-001); Tier-2 registry and row-lock inventory unchanged (INV-LOCK-003). The outbox given a caller's `store` locks the same row in that transaction at the same point and condition as its old UPDATE, so its callers' lock sets (group cancel, organiser child refund, hand-back completion) are unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: key is the payment id; under the row the pointer is re-read and compared with the caller's `expectedPointer` (a different non-null note recorded meanwhile refuses; null passes), then `mayRecordAsCanonicalRefundNote` re-judges the note.
- Status-guarded claim and proof that a lost claim runs no side effect: a refused adoption writes nothing and returns false; the booking repair reports it `skipped`. Proofs in `xero-refund-repair-lost-claim-void.realdb.test.ts` (void-first with a busy second holder, adoption-first, newer note recorded meanwhile, pointer released meanwhile), which failed before the fix.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5824 and #5310 (the adoption this extends); #5799 (ALP-889) and #5801 (ALP-890) touch other sections of CONCURRENCY_AND_LOCKING.md and advisory-lock-guard.test.ts; #5822 (ALP-893) touches xero-booking-repair-passes.ts imports and another case. All three merge cleanly with this head (git merge-tree). Counterpart: the inbound explicit void and the #4161 heal, unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

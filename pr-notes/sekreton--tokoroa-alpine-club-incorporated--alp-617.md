<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-617`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: no new writer, lock, transaction or guarded transition. The change is one read-only classifier (`findCapturesXeroNeverReceived`) and three callers that read it: the refund-note routing that `charge.refunded` and the card-refund resend preflight share (`queueRecordedCardRefundNotes`), the note-eligible cash (`resolveRefundNoteEligibleCash`) and the coverage above cash. `INV-LOCK-001` (tier), `INV-LOCK-002` (order, the per-lodge key) and `INV-LOCK-003` (registered sites) are untouched; no advisory-lock key is added or copied. Where a caller passes a transaction client, the classifier reads on it and takes no lock of its own (`INV-PAY-110`).
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The webhook's refund rows are written under its existing Payment-row lock before the routing runs; the classifier then reads them, the duplicate-capture refund rows, the superseded-intent refund rows, the invoice's stored list of captures and the capture's recorder, all as committed state.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The skip happens before any enqueue, so it adds no side effect to guard. Its one write is an audit entry written once per newly recorded refund delta. A replay of the same `charge.refunded` records no new delta and writes nothing; `unreceived-capture-refund-note.realdb.test.ts` case (a) proves it on real PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the late-capture exclusion this sits beside is PR #5304 (#4383), kept as it was. The plan also cites #5534 and #5734. Last merged PRs on these modules: #5549, #5505, #5471, #5385, #5460, #5428, #5304, #5176, #5174, #5100; none changes a lock that this reads under. Readers of `resolveRefundNoteEligibleCash` are unchanged apart from the extra excluded cents. PR #5760 has merged. This branch keeps its `readCreditReleaseReceiptInvoiceId(paymentIntentId, db)` shape, with no `notesRefunds` filter, so the classifier's reads stay on the caller's client. The review fixes add no lock, transaction or guarded transition: the primary invoice's link save writes one more figure (`paymentIntentIdsRefundedAtBuild`) inside its existing transaction, the refund-note enqueue and the note worker's executed payload each carry one more key (`neverReceivedExcludedAtSizing`) in the write they already make, and every other change is a read.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

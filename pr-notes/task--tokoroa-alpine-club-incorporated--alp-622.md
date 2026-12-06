<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-622`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock, key or participant; the lock inventory is unchanged (`INV-LOCK-003`). The credit-release sweep (`recordCreditReleasePayments`) still takes no lock: its ledger reads, the new late-capture decision read (`readLateCaptureDecision`), the Xero call and the link write stay outside any transaction (`INV-ADDPAY-046`). After it records a late capture, `answerKeptLateCaptureRefunds` runs after the Xero call returns and takes only the approval task's row in its own transaction, as it already does for the kept-capture invoice and the capture's own receipt. The receipt verdict now also reads the sweep's `CREDIT_RELEASE_PAYMENT` links; it adds no lock and is read under each caller's existing order (`lock(1)` -> Payment -> task row -> anchor). The capture's own receipt now also stores the sweep's share it left out (`creditReleaseCents`) on the plan it already stores under its anchor lock before the Xero call; no new write, lock or order.
- Immutable pre-lock key source and mutable under-lock re-read: N/A for the sweep (no lock). The decision it reads is mutable and read unlocked: a keep or reopen committed after that read is seen by the next run, since a stand-down writes nothing; an approval committed after the sweep records is answered by the receipt verdict, which counts the sweep's payment, so the refund still gets its note.
- Status-guarded claim and proof that a lost claim runs no side effect: No new claim. A stand-down (treasurer still deciding, or refunded) writes no row, sends no alert and makes no Xero call (`credit-release-xero-payment.test.ts`, "waits, writing nothing and telling nobody"). The follow-up's notes keep their existing idempotency (per-capture noted cents; the waiting note's own key), pinned by the second delivery and second run in `credit-release-refund-note.realdb.test.ts` and `kept-change-capture-record.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5534 (the paid-another-way receipt split and the sweep's waiting plan, whose wording this changes), #5304 and #5301 (the late-capture receipt cap and receipt owed), #5734, #5538, #5701 and #5712 (the latest merges touching these modules); their suites `late-capture-xero-receipt.test.ts`, `late-capture-xero-receipt-verdicts.test.ts`, `card-refund-paid-another-way-xero.test.ts`, `xero-booking-repair.test.ts`, `kept-change-capture-record.realdb.test.ts` and `credit-release-refund-note.realdb.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

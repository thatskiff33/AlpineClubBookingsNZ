<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-641`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. This is PR 1 of the two #4997's build plan names ("the Xero bank-transaction wrapper, fakes and scope. Nothing sends."), built to that plan; PR 2, the poster, follows as its own pull request. Recorded for review, not an owner decision: the lock-refusal recogniser reuses `isLockedPeriodRefusal` and `isXeroValidationRefusal` from `xero-cash-credit-refusal.ts` and `responseProvesXeroRefusedCreate` from `xero-json.ts` rather than adding a fourth lock-wording regex. A reference searched for exactly goes through the new `xero-where.ts`; the two older lookups with their own copy of that rule (`xero-credit-note-correction.ts`, `bank-refund-void-answer.ts`) and the three with none are left as they are, and the own-money receipt (#5527) keeps its own bank-transaction reader: moving them is outside this issue and is queued as Sekreton ALP-894 (with ALP-893). The granted-scope check reads the access token's `scope` claim, which the owner's sandbox capture is asked to confirm (`docs/TESTING.md`).

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer of application state changes. `xero-bank-transactions.ts` is a provider wrapper with no caller yet; it opens no transaction, takes no lock and writes no row (`callXeroApi` writes its usage row as every Xero call does). INV-LOCK-001: no tier applies. INV-LOCK-002: no key, so no order; no advisory key added. INV-LOCK-003: no new lock site to register. The setup snapshot's new scope read is a read of the stored token set.
- Immutable pre-lock key source and mutable under-lock re-read: No lock is taken. Each create is sent under the idempotency key its future caller passes; the wrapper never builds or changes one.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim is added. The future callers (the #4997 poster, #4621) claim through the outbox as every queue type does.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5527 (the own-money receipt, the one existing `createBankTransactions` caller, unchanged; its fake model `createReceiveOverpayment` is unchanged and its suites re-run); #5771, #5772, #5746, #5722, #5654, #5646, #5609, #5602, #5541, #5514 last touched the Xero config, fake, transport or setup readiness and none changes a writer here. `xero-environment-write-gate.test.ts` registers the two new operation names.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

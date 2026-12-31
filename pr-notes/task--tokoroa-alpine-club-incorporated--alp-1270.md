<!-- ALP-1270: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: none added or changed (`INV-LOCK-001`, `INV-LOCK-002`). The reads that hold a document back are plain reads and take no advisory key or row lock, as before; they now match a second error code. No locked site is added, moved or renamed, so nothing is registered (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: no new lock. The held-document reads run after the outbox has claimed the row and before any Xero call, in the order they had: the unanswered read before the resolved one, so a row settled between the two still closes its copy.
- Status-guarded claim and proof that a lost claim runs no side effect: a held copy is closed through the run's own claim, as before. A cancelled booking's operation is now looked up in Xero before that close. The look sends nothing. Where it stops the close, the run's own claim fails the row under `XERO_WRITE_UNANSWERED`, so the row stays held. A claim lost meanwhile makes that write, or the close, match nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last merged on these files are #6223, #6229, #6205, #6153, #6155, #6138, #6111, #6096, #6072 and #6083. #6155 (ALP-1198) wrote the hold for a time-out; this widens what counts as unanswered and keeps its reads and their order. #6222 (ALP-1271) reads `endedWithoutAnAnswer` for credit-release payments, so a dropped connection or a 5xx there is now held too. #6223 (ALP-1294) names a made invoice on its row: such a row holds no copy, because any run links that invoice, and its check for a cancelled booking now looks in Xero before it closes a held row. #6205 (ALP-1300) keeps a failed card payment's row PARTIAL and looks on the invoice before paying: unchanged. #6236 (ALP-1324) is merged in and touches none of these files. #6111, #6096 and #6138 are the extra invoice's own gate (`INV-PAY-183`): not changed, and it already read these endings as unanswered. During a blue/green cutover the old release does not hold a dead worker's row, as today, and holds one under `XERO_WRITE_UNANSWERED`, whichever release wrote it. Proven on PostgreSQL by `xero-unclear-endings.realdb.test.ts` and `xero-held-documents-both-answers.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

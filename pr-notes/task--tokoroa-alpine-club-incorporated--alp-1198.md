<!-- ALP-1198: this pull request's notes file, named from its head ref.
     `verify` reads it only for a section the description lacks.
     pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Xero outbox and retry workers, which take no advisory lock: each owns its row by a claim. No lock key, lock order or lock site is added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). The refund-note rule is write then read, as #3880 made it: a run claims its row RUNNING, then asks `assertNoRefundCreditNoteInFlight`, then `assertNoUnansweredRefundNote`. A sibling that Xero has not answered is seen by the first while it runs and by the second once it has failed, so the order of the two matters and is stated beside them. A group settlement's replacement invoice follows the same rule at the outbox's claim: an earlier attempt still RUNNING is read first, then one unanswered. Only an earlier row holds a later one.
- Immutable pre-lock key source and mutable under-lock re-read: no lock is taken. The payment id, the settlement id and the correlation key a hold is read from never change on a row. The dispatcher reads the unanswered row before it reads a resolved sibling, so one resolved between the two reads still closes the queued copy.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The hold is asked after `claimXeroOutboxOperation` has won and before any Xero call, and the row is closed or put back through the same claim (`completeXeroSyncOperation`, the existing wait path). A row not won is skipped before the hold is read.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on the outbox, retry queue, refund notes, credit-release payment, credit check and Xero client are #6149, #6138, #6111, #6101, #6096, #6077, #6072, #6069, #6047 and #6033. #6111 (ALP-1154) made the wire abort, which this change reuses for every call. #6138 (ALP-1179) and #6096 (ALP-1125) made the extra invoice's own send gate, which is left as it is and is exempt from the new hold. #6033 and #6047 made the void holds on refund notes, which are unchanged. `main` is merged in up to #6150 (ALP-1254), which changes none of these files. The group invoice's attempt keys and its `lock(1)` fences (`INV-PAY-105`) are unchanged. Counterpart tests: `xero-operation-outbox`, `xero-operation-queue`, `xero-refund-note-crash-window`, `xero-resolve-refund-note`, `xero-unanswered-write`, `xero-group-settlement-invoice-outbox`, `cron-credit-reconciliation` and `credit-release-xero-payment`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): no new one. The documented exception, the Xero invoice email sent under its delivery lock, keeps its deadline. The request is now ended on the wire at that deadline; before, the lock was released while the request went on.

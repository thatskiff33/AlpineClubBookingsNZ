## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The hand-back completion (`resolveManualRefundTask`) inserts the same one outbox row in the same transaction, under the global key and rows it already holds. The row's payload gains `noteWording: "cash"` when the officer said cash. No lock, key, tier, order or registered site is added, moved or removed (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The cash answer comes with the officer's request and is not stored state, so there is nothing to read again. The route it rides on is still chosen under the completion's locks.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. The completion's guarded `updateMany` on the task still comes before the note is queued, so a lost claim rolls back with no outbox row. The wording is in no idempotency key: a hand-back whose note is already queued gets that row back as it is, which `xero-operation-outbox.test.ts` pins.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Recent merges on the changed production files: #6238 #6149 #6112 #6109 #5953 #5949. Merged into this branch since it was built: #6279 #6280 #6281 #6283, none on those files. Counterparts read: an edit review's own note, which already carries the wording (#3935); an operator's retry, which keeps what the row stored and adds nothing; and the builder, which already reads the field, so deployed code can run a row written by this one and the other way about. Open pull requests were not checked: the builder works without GitHub.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

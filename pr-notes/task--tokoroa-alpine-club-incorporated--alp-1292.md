## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A: no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: member credit only (`INV-LOCK-001`). Sorted `lockMemberCreditLedger` keys precede `lockXeroCashCreditDocument(id)` on approval (`INV-LOCK-002`); requests take member keys only. No global or lodge lock, new key or registration change (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: member and document ids come from the request. Under both keys the loader compares Xero's contact, date and total with the same saved row used to match grants and receipts. Refresh uses its cursor, not these keys, but cannot change a row already read into memory. The balance comes from Xero and need not match the snapshot.
- Status-guarded claim and proof that a lost claim runs no side effect: refusal precedes the unchanged PENDING to APPROVED `updateMany`, lot and audit. `member-credit.test.ts` checks those calls never run. `xero-cash-credit-own-money-grant.realdb.test.ts` checks the request, document, credit count and audit count.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6164, #6158, #6136, #6116, #5986, #5801, #5788, #5766, #5722 and #5641 on backing, conversion, overlap marks, receipt findings and member credit. #6164's contact check now covers date and total without changing #6158's merge re-reads. Marks and named deductions share the check; receipt stamping keeps the same member then document order. Open #6155 (1d59ab4195) changes allocation recovery and how a failed credit note is resolved, which take the global key then the member key; not this approval, its document key or its checks, and the two branches merge without conflict. No change to the allocation writer, outbox, claim order or schema. Old readers see the same rows.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. Xero is read before the transaction.

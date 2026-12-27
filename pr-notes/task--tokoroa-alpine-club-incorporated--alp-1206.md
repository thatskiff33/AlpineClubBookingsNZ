<!-- ALP-1206: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1206`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Two credit-ledger writers: the credit-deduction correction worker (`src/lib/xero-admin-credit-deduction-correction.ts`) and the officer's cancel (`src/lib/admin-credit-deduction-cancel.ts`). `INV-LOCK-001`: both stay on the per-member credit-ledger key alone, with no global or lodge key. `INV-LOCK-002`: each transaction takes one member key. When a member merge has moved the correction, the worker ends that transaction with nothing written and starts another on the new holder's key, so two member keys are never held together. `INV-LOCK-003`: no key is added; the worker's three lock calls become one, in a local helper, and cancel's stays where it was.
- Immutable pre-lock key source and mutable under-lock re-read: The correction's `memberId` is read before the Xero calls and is not immutable, because a merge moves it. That was the fault. It is now the first read under the key, through the same transaction. A merge takes both members' keys before it moves a row and keeps them to commit, so a holder that still matches cannot change before the transaction ends.
- Status-guarded claim and proof that a lost claim runs no side effect: Every guarded update is kept, in its order. The holder is compared before any of them, so a moved correction writes nothing under the old key; the mocked tests list each worker transaction's key and its correction and line writes. The worker stops after three transactions whose holder had changed, and the operation fails and can be retried. Cancel refuses before it claims the operation or the correction, and before any restore row or audit row.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged pull requests on these files: #5514 (built the correction), #5801 (cancel's journal posts and the merge's credit keys), #6061, #5793, #5787, #5738 (member merge and its relations), #6124, #6116, #6112, #6101 (the lock guard and locking guide). Open pull requests read on 28 Dec 2026 (NZ time): #6121 (ALP-1167) also edits the locking guide, the state machines page and the lock guard test, in other sections; #6128 (ALP-1211) edits the first two. ALP-1179 has a pushed branch and no open pull request, and touches the same three shared files. None changes the worker or cancel. Counterpart writer: `executeMemberMerge`, which try-locks both members' keys, raced here on real PostgreSQL in both orders for the worker and for cancel. While a deploy runs both versions, a server on the release before keeps the old gap until it stops; stored data, keys and their order are the same, so the two exclude each other as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The Xero calls stay outside every transaction, unchanged in number and order.

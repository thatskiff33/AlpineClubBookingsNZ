<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1168`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: member credit writers (`INV-LOCK-001`: per-member credit-ledger key and per-document cash-credit key, no global or lodge key). Order is `lockMemberCreditLedger(memberId)` first, `lockXeroCashCreditDocument(id)` last (`INV-LOCK-002`). No new key and no new order. The approval of a mark is a new user of both keys, its withdrawal a new user of the member key; both are registered in `advisory-lock-guard.test.ts` and the writer index of `docs/CONCURRENCY_AND_LOCKING.md` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the member id is the request row's owner and the document id is the one the request names; neither is ever updated on a request, except by a member merge. Under the member key the request is read again (status, names, amount), then the grant, pending deductions, credit lots, corrections and marks; the document's converted credit is read after its key. The Xero balance is read before the transaction, and refused if credit used that document at or after the reading or is still returning to it.
- Status-guarded claim and proof that a lost claim runs no side effect: approval claims by `updateMany` on `status: PENDING`, withdrawal by `updateMany` on `APPROVED` and not withdrawn. A claim that changes no row throws inside the transaction before the audit row is written. A mark writes no credit, journal, Xero operation or notice at all. Proved on real PostgreSQL by "two officers approving one mark" and "a withdrawal sent twice is recorded once".
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged PRs on these credit files are #5986, #5801, #5788, #5766, #5722, #5706, #5641, #5650, #5609 and #5514 (also read: #5460, #5150). Counterpart writers: conversion approval (#5204), own-money receipts (#5527), officer deductions and their correction notes (#5241), booking spends and returns, the Xero snapshot refresh, and member merge. Conversion, deduction and grant approvals keep their keys, order and claims; only the figure they subtract changes. `xero-cash-credit-duplicate-warnings.realdb.test.ts` races a mark against a second approval, a second mark, a deduction, a conversion, and a second member on the same document. Open PRs could not be listed from the build sandbox (no GitHub access), so the lane checks them before merge.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. Xero is read before the transaction opens, with no lock held.

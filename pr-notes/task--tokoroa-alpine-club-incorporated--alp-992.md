## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: none changed. Two single-row writers of the encrypted credential store, `markExchanging` and `removeEndedSignIn`, move from `bounce-mailbox-sign-in.ts` to `mailbox-pending-sign-in.ts` and take the credential's name as a parameter; the bounce mailbox passes the same one. Each is still one short credential transaction with one row lock and no advisory lock, so no writer joins or leaves a tier or changes an order (`INV-LOCK-001`, `INV-LOCK-002`), and no advisory-lock site is added to register (`INV-LOCK-003`). `credential-actor-census.test.ts` lists both at their new path.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The finishing transaction in `completeBounceMailboxSignIn` still locks the settings row first, then claims the pending sign-in, then reads the row.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The mark and the removal are claimed on the version read. A lost mark makes no provider call (`bounce-mailbox-sign-in.test.ts`), and a lost removal leaves the newer sign-in (`mailbox-pending-sign-in.test.ts`, new). `bounce-mailbox.realdb.test.ts` runs the races unchanged against PostgreSQL.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: the last ten merged on the files changed here are #6113, #6104, #5651, #5606, #5602, #5280, #4895, #4792, #4720 and #4582. #5651 wrote this sign-in and #6104 added the Google cancellation, which stays where it was. None of the five PRs open on 2 Jan 2027 (#6279 to #6283) touches these files. None conflicts, because no lock, transaction, order, claim or stored format changes, so the deployed old code and this code read each other's pending sign-ins.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

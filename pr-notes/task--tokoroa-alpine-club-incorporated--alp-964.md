## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Xero refund recount. Ordinary row claim, Payment row for note checks or a bank reduction, global lock(1) then Payment for unproven capture. No tier, order or registered site changes (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: Payment id from the recount. Note rows and capture evidence are rechecked as before. Retry reads the same direct matches it now considers; it writes only lost payments.
- Status-guarded claim and proof that a lost claim runs no side effect: The claim matches id, status, amount, refunded amount and updatedAt. A miss does not write or record a paid-status episode. xero-credit-note-repairs retries B alone; voided-note-unproven-unrefund covers a concurrent status change.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open #6238 changes floor inputs, #6261 joining fees. Last ten on the production files: #6242 #6223 #6209 #6053 #6031 #5828 #5801 #5765 #5714 #5647. Recent inbound work also includes #6258 #6245 #6232 #6229 #6234 #6224 #6228 #6208. Allocation and void writers, settlement, ledger, outbox and status rules are unchanged. xero-shared-note-counted-once checks spill, replay and last-only floors; the locked audit remains the only episode claim.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A: no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer or lock changes (INV-LOCK-001, INV-LOCK-002, INV-LOCK-003). The page uses the existing record of leaving the wizard. INV-PAY-182 still owns retries.
- Immutable pre-lock key source and mutable under-lock re-read: No lock or database read. The page neither issues a new press nor consumes the kept key when a reply arrives after leaving.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim or status transition. A late card reply no longer scrolls the new page.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open #6149 does not touch these files. Last ten on Book a Stay, the booking desk and use-booking-price: #6147, #6144, #6128, #6137, #6108, #6107, #6105, #6099, #6093, #6095. The wizard keeps #6147's late-answer wording and #6099's watchQuote test. No desk, create route, payment, outbox or counterpart writer changes. Page and persistence tests cover replies after returning and reuse of the key.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

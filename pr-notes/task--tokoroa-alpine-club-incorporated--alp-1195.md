## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Admin Unhold only clears hold metadata on one booking. It cannot increase occupancy or change status or settlement money. No advisory tier is needed (INV-LOCK-001), no key or order changes (INV-LOCK-002), and there is no new site to register (INV-LOCK-003).
- Immutable pre-lock key source and mutable under-lock re-read: The route uses the booking id. PostgreSQL rechecks the write conditions after waiting for the booking row. No lodge key is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: The update requires no deletion and the same status, hold time and officer. Zero rows returns 409 before the audit insert. With the old id-only write, payment, confirmation, a replacement hold, a change of holder and deletion each returned 200 instead of 409 in `group-clean-up-capacity-hold-race.realdb.test.ts`. With the zero-count check removed, `admin-capacity-hold-route.test.ts` returned 200 instead of 409.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open on 28 Dec 2026: #6112, #6121 and #6128; none touches the route or its two test files, and all three edit other parts of `docs/CONCURRENCY_AND_LOCKING.md`. #6128 also edits other tests in `mcp-bookings-officer-bookings.test.ts`. Last ten merged on the route and its two test files: #6125, #6124, #6110, #5457, #5461, #3480, #2855, #2031, #1911, #1783. Placing a hold (#6110) still takes the lodge key; cancellation (#6124), payment reconciliation and group settlement still take global then lodge. The release waits only on the row, so it adds no reverse order. The AI app answer (#5457), body handling (#5461) and overbooking record (#1783) are unchanged. No schema change, so old and new versions run side by side; an old instance keeps the race until it is replaced.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

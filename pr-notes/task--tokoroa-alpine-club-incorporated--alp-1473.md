## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed. Documents only, apart from
      the invariant id in two error strings and two test comments.

## Citations Left On Moved Invariants

- `docs/invariants/WORD_BUDGETS.md` `INV-MOD-025` — history naming the entry that was split
- `docs/END_TO_END_TEST_MATRIX.md` `INV-MOD-025` — cited for nights held over the envelope and the ignored `guestStayRanges`
- `docs/MAINTENANCE.md` `INV-MOD-025` — cited for old bookings being left as they were
- `docs/STATE_MACHINES.md` `INV-MOD-025` — the one citation left is for pricing the night set, not the envelope
- `scripts/audit-mid-stay-edit-history.ts` `INV-MOD-025` — cited for history not being repriced and the audit that lists it
- `src/lib/mid-stay-edit-history-audit.ts` `INV-MOD-025` — cited for history not being repriced and the audit that lists it
- `src/lib/mid-stay-edit-history-audit-report.ts` `INV-MOD-025` — cited for history not being repriced and the audit that lists it
- `src/lib/__tests__/booking-edit-guest-ranges-sparse.test.ts` `INV-MOD-025` — cited for gap nights, the early leaver's gap and the unitemised quote line
- `src/lib/__tests__/calculate-modified-pricing-capacity.test.ts` `INV-MOD-025` — cited for nights over the envelope
- `src/lib/booking-edit-guest-ranges.ts` `INV-MOD-025` — cited for the night set, the nights an edit sells, added guests and the uncovered tail
- `src/lib/booking-modify-plan.ts` `INV-MOD-025` — cited for the night list the writer hands on

<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-993`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. No writer is added or changed and no lock is taken (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`: no tier, no key, no new site). The booking page's and the pay link's narrative read their money facts in one read-only `RepeatableRead` snapshot (`withReadOnlySnapshot`: `SET TRANSACTION READ ONLY`), which the server refuses to write in.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock. Every money fact the narrative states (booking status, review outcome and restore rows, events, `readBookingAmountOwed`, `readBookingCashCover`, a cancelled card refund's tasks and rows) is read inside the one snapshot through its `tx`; `amount-owed-one-home.test.ts` refuses any `prisma.` read inside either loader's snapshot.
- Status-guarded claim and proof that a lost claim runs no side effect: None: nothing is claimed. The pay link's existing burn (`paymentLink.update` on a paid-like status, cohort G2) is unchanged and runs after the snapshot closes.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the changed production files: #5885, #5858, #5571, #5285, #5138, #5102, #5108, #5068, #5079, #4534. Narrative and cash-reader history includes: #5885 (ALP-1001), #5858 (ALP-941, `bookingPaymentTaken`), #5571 (ALP-633), #5285 (ALP-666, the cash-cover reader), #4378, #4318, #4209, #4167, #4160, #4139. Counterpart writers were run, not changed, in `booking-narrative-cash-cover.realdb.test.ts`: card settle, bank switch, card refund recording, draft confirm, credit-only pay step, manual settle, group settle, superseded hand-off, legacy backfill, admin date shift. Blueprint section 5's "CONFIRMED and covered" moment reads paid.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

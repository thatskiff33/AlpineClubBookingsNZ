<!-- ALP-757: this pull request's notes file, named from its expected head ref
     `task/tokoroa-alpine-club-incorporated/alp-757`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

Built to the approved ALP-757 plan (PR 1 of #5291). GitHub #5291 is hidden
while the agents account is suspended, so the plan's lane choices (label
backdating refused, frequency and basis recorded only, no epic) are taken from
the plan, under the owner's 7 Dec 2026 instruction to take recommended options.
Engineering choices made inside the plan:

- The past-change guard counts subscription charges and subscriptions as well as bookings. The plan named bookings; a subscription's Xero documents take their treatment from the charge's (or the subscription's) `createdAt` the same way (`xero-tax-anchors.ts`), so a past change over one would make its later credit note disagree with its invoice. The entrance fee's anchor (a Xero operation) is not counted: only a club with Xero on has one. Decision record: #5291
- `countBookingsAnchoredBetween` lives in `booking-tax-anchor.ts`, beside the anchor's one definition, not in `club-tax-admin-state.ts`: the writer needs it inside its transaction, and the admin-state module already imports the writer. Decision record: #5291
- "Treatment" for the date rules is registration, rate and the Xero code, not registration and rate alone: the code is what a Xero document carries, so changing a past period's code would change its later documents. With Xero off the code never changes, so this differs from the plan only for a club with Xero on. Decision record: #5291
- With Xero on, Xero is read only when a save changes some date's treatment, so a return-record edit of a past period whose code Xero no longer carries still saves. A treatment change that only appeared after the pre-transaction plan (a concurrent save) is refused `stale` (409) rather than saved unchecked. Decision record: #5291

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: one settings writer, `saveClubTaxPeriod` and `deleteClubTaxPeriod` in `src/lib/club-tax-settings-write.ts`, each one Serializable transaction over `ClubTaxSettings` plus its audit row, with no advisory lock (`INV-LOCK-001`), the shape the scheduler it replaces had (#4632). A treatment change touches only dates after the club's today, which no charge anchors in yet, or a closed past range that ends by today, which no new charge can join (a charge's anchor is its creation moment). No advisory key, order or lock site added (`INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: no lock key. Inside the transaction the schedule is re-read and the save or delete re-planned; the date rule is re-checked against the club's today then (a save checked at 23:59 cannot commit a change that started at midnight), and the anchored bookings, subscription charges and subscriptions are counted again for each closed past range.
- Status-guarded claim and proof that a lost claim runs no side effect: no claim. Serializable aborts the loser of two saves (P2034), and the unique `effectiveFrom` index refuses a duplicate start (P2002); the route answers both, and P2028, a retryable 503. Nothing outside the transaction is written. Proven in `club-tax-settings-write.test.ts` (re-check across club midnight, refusals write nothing) and `club-tax-schedule-booking.realdb.test.ts` (a past change over a real booking is refused and writes nothing).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: reconciled with main at baf33a4c85 and its last 10 merged pull requests (#5773, #5768, #5765, #5764, #5738, #5763, #5762, #5746, #5761, #5759); none writes `ClubTaxSettings` or changes the schema. Counterpart readers, unchanged: `loadClubTaxSchedule` callers (`xero-tax-anchors.ts`, `member-money/internal/door-context.ts`, `xero-tax-health.ts`, the generated booking invoice offer). Migration `20270112060000` sorts after main's newest (`20270111020000`) and every migration on the fetched remote branches; open pull requests could not be listed from this sandbox, so re-check before merge. Tests: `club-tax-settings-one-writer-census.test.ts`, `club-tax-settings-write.test.ts`, `club-tax-schedule-booking.realdb.test.ts`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. Xero's tax rates are read fresh before the transaction, and only with the Xero module on (`INV-LOCK-004`).

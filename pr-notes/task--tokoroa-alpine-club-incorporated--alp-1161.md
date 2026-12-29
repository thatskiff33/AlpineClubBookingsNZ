<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1161`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. The behaviour, doors, locks and journal lines are the approved plan's. The hand-back wording sits in one new pure module, `src/lib/cancel-hand-back-words.ts`, because `src/lib/booking-cancel.ts` may not grow.

One defect in the way was fixed with it, as "Change discipline" asks: the **Approvals** tab could not show an organisation's booking (the page read a member who was not there), so an officer could not reach the rejection this plan repairs. The route now loads the organisation and the card names it.

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: the paid cancel claim (`cancelBooking`) and its hand-back closer, both unchanged: global `pg_advisory_xact_lock(1)`, then the per-lodge capacity key, then the member-credit key (none for an organisation), then the Payment row (`INV-LOCK-001`, `INV-LOCK-002`). No key, order or lock site is added, so nothing new is registered under `INV-LOCK-003`.
- Immutable pre-lock key source and mutable under-lock re-read: the booking's lodge is the key source, as before; the booking, its owner and its payment are re-read under the locks before the refund method is decided.
- Status-guarded claim and proof that a lost claim runs no side effect: the existing status-guarded cancel claim. `organisation-paid-cancel-hand-back.realdb.test.ts` runs two cancels at once on real PostgreSQL: one succeeds, the other answers 409, and there is one task and one officers' alert.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last ten merges on `booking-cancel.ts`: #6173, #6053, #6031, #5994, #5982, #5975, #5956, #5949, #5927, #5918. The counterpart writers are the late-cash hand-back (`handBackOrganisationLateCash`), `reserveOrganiserChildRefund` and `resolveManualRefundTask`; none is changed, and `cancel-card-refund-shortfall.realdb`, `organisation-late-capacity-hand-back.realdb` and `organiser-by-hand-tiers` cover them.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

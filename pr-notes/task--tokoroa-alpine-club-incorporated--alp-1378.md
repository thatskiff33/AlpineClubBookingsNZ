<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1378`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new writer, key or order. `checkCardPaymentOffer` takes only the booking's lodge key, through `acquireLodgeCapacityLock` (the single mint, `INV-LOCK-002`), and writes nothing, so it needs no `lock(1)` (`INV-LOCK-001`). The payment link already took that key before a new payment; it now takes it before handing back an unfinished one too. The pay step takes it in a transaction of its own when its global, lodge, member transaction did not run. That one has committed before this starts, so the two never nest. No `lock(1)` site is added, so `INV-LOCK-003` has nothing to register; the new read site is described in `docs/CONCURRENCY_AND_LOCKING.md`, after the pay transaction.
- Immutable pre-lock key source and mutable under-lock re-read: Only `Booking.lodgeId` is read before the lock. Status, review, credit choice, dates, guests with their nights, hold, stamp and origin request are all read after it, and the link's `revokedAt` too.
- Status-guarded claim and proof that a lost claim runs no side effect: The check claims nothing. The claims stay where they were: `attachMintedCardIntent` under `lock(1)` for a new payment, and `markBookingPaymentSucceeded` when the money arrives. Beds taken between the check and the payment are caught there: "a page left open can still pay after the refusal, and the money goes back as before" in `held-booking-pays-when-overbooked.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on the three source files: #6228, #6202, #5788, #5794, #5649, #5549, #5175, #5096, #5079, #4791. Counterparts read: #6228 (ALP-1288, the shared bed rule and the hold release under the same key), #6202 (ALP-1276, an open review stops a payment being offered), #5649 (an officer's "do not notify" cleared as the payment is handed back, now only after the check allows it). On 31 December 2026 no other unmerged branch on GitHub changed these files, `payment-reconciliation.ts` or `booking-status.ts`. No schema or migration. During a blue/green deploy the old version keeps its old answers until it stops.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

Mutation evidence (ALP-1378), each guard turned off once and the named test seen red. "PostgreSQL" is `held-booking-pays-when-overbooked.realdb.test.ts`, "offering a card payment once the last beds have gone".

- Link, before handing back an unfinished payment: `payment-link.test.ts` "is refused when no beds are left, and left as it is" and four more; PostgreSQL, two link cases.
- Link, before a new payment: `payment-link.test.ts` "revalidates capacity under the advisory lock and refuses when beds are gone" and seven more; PostgreSQL, seven cases.
- Pay step, before handing back an unfinished payment: `payment-intent-routes.test.ts` "one already started > is refused when the booking holds no beds, and nothing is made, cancelled or written" and three more; PostgreSQL, two pay step cases.
- Pay step, before a new payment: the same test under "a first payment" and "a new one after a refund", and six more; PostgreSQL, two pay step cases.
- Pay step, the count skipped after its own transaction made one: `payment-intent-routes.test.ts` "counts a draft's beds once, as it leaves draft".
- Pay step, the review read under the lock: "is refused when a review opened just before", three cases.
- A processing payment sent through the check: `payment-intent-routes.test.ts` "hands back a payment the bank is processing without counting beds", `payment-link.test.ts` "is handed back uncounted while the bank is processing it, and recorded once it went through"; PostgreSQL, one case for each door.
- The lodge lock: `payment-bed-check.test.ts` "locks the lodge, then judges the booking read after it".
- The status read under the lock: `payment-bed-check.test.ts` "refuses a cancelled booking before anything else is asked" and four more.
- Pay step, each of the check's two answers ignored (`pay-step-card-offer.ts`): "is refused when the booking read under the lock is cancelled" and "is gone", six cases; "is refused when the booking holds no beds", three cases.
- Pay page, telling a full lodge from a fault (`BookingPaymentWrapper.tsx`): `booking-payment-wrapper.test.tsx` "says there are not enough beds, with no card form and no error report (ALP-1378)" and its twin for a payment going back.
- Pay step, saying an earlier payment is going back: `payment-intent-routes.test.ts` "says an earlier payment is going back as well, when a later change replaced it".
- Link, the same, for the booking's own payment and for one it has moved past (either place it is asked): `payment-link.test.ts` "says the earlier payment is going back as well as no beds", one case each.
- Link page, showing that answer after a payment on an open page: `page.test.tsx` "a card success on a payment going back, for a booking with no beds now, says both and offers no payment (ALP-1378)".
- "Its beds are its own" removed from the shared rule: 14 unit cases and 38 PostgreSQL cases.

Stated limit: handing back a started payment now waits for the lodge lock, so if another job holds that lock for more than about five seconds the member is told to try again. Nothing is charged. This is the same wait a new payment on the link already had, and avoiding it would mean offering a payment without counting the beds.

One existing case described the old behaviour and changed with it. `parked-review-edit.realdb.test.ts` started a first payment on a full lodge for an approved booking that held no beds, then expected the refund. It now expects the refusal, and fills the lodge after the payment starts to keep the refund covered.

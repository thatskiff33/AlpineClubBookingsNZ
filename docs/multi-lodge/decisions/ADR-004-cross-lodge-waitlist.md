# ADR-004: Cross-Lodge Waitlist Opt-In

## Status

Accepted (owner decisions recorded 2026-07-03). Implemented 2026-07-03
with the implementation notes below.

## Context

A waitlist entry is bound to the lodge that was full (feature-overview
"Boundaries and Non-Goals"), and the cross-lodge case was deferred until
per-lodge availability (phase 3), eligibility (phase 4), and the
booking-flow lodge context (phase 8) were stable. All three are delivered.

The club's two lodges are close enough that a member waitlisted at one
would often accept a bed at the other. Today they cannot say so: the
waitlist processor (`processWaitlistForDates`) scans candidates in global
`createdAt` order, checks capacity only against each candidate's own
lodge, and offers only that lodge.

Two properties of the current machinery shape this design:

- **Price is locked at waitlist creation.** `createWaitlistedBooking`
  prices against the entry's lodge and `confirmWaitlistOffer` never
  reprices — an offer today is always for the original lodge at the
  original price.
- **A booking's `lodgeId` is immutable in practice.** Promo redemptions
  are validated against the booking's lodge and not re-checked later;
  split-booking children must stay at their parent's lodge; allocations,
  audit events, and finance records all assume the lodge never changes.
  Mutating `lodgeId` on an existing booking would need every one of those
  handled by hand.

## Decision

### Owner decisions (2026-07-03)

1. **Queue order is configurable, club-wide.** Two modes:
   - `OWN_LODGE_FIRST` (default): when capacity frees at lodge X, X's own
     waitlist is served first in join order; only then are cross-lodge
     opt-ins from other lodges' queues considered, also in join order. No
     one is overtaken in a queue they joined. *As implemented, "own first"
     holds per candidate, not per event — see the 2026-07-08
     implementation note below (owner-accepted, #1566): across candidates
     the pass runs in club-wide join order, so the freed lodge's queue is
     not necessarily exhausted first.*
   - `MERGED`: everyone whose entry could be satisfied at lodge X — its
     own queue plus opt-ins — is ranked purely by `createdAt`.
2. **Cross-lodge offers require explicit confirmation of the new price.**
   The offer email states the alternate lodge and its price for the same
   guests and dates; nothing changes until the member confirms on the
   offer screen. Same-lodge offers keep today's flow untouched.

### Opt-in model

- New junction `BookingWaitlistAlternateLodge` (`bookingId`, `lodgeId`,
  unique pair): the lodges a waitlisted member would also accept. The
  entry itself stays bound to the lodge the member asked for —
  `Booking.lodgeId` keeps its meaning, positions and emails are unchanged
  for members who never opt in.
- The booking flow's waitlist prompt offers the opt-in only when a second
  active lodge exists (ADR-002 presentation rule) and only for lodges the
  member is eligible to book (phase 4). The waitlist create API validates
  the same on the server.

### Processor

`processWaitlistForDates` gains a cross-lodge pass per the configured
mode. A cross-lodge candidate is offered lodge X only when: X has
capacity for every night of their stay, the member is still eligible for
X, and X's seasons can price the dates (no offer at an unpriceable
lodge). The offer records what was offered: new nullable
`Booking.waitlistOfferedLodgeId` and `waitlistOfferedPriceCents` (both
null for a same-lodge offer, so existing rows and flows behave
identically).

### Acceptance: create-and-cancel, never mutate

Accepting a cross-lodge offer does **not** move the existing booking.
The confirm endpoint, inside one transaction holding the offered lodge's
capacity lock, creates a fresh booking at the offered lodge through the
standard creation path — which re-validates eligibility, re-validates any
promo against the offered lodge's restrictions, re-prices from that
lodge's seasons, and handles split parties correctly by construction —
then cancels the waitlist entry with audit events linking the two
bookings. If the fresh price no longer matches the offered price (rates
changed between offer and confirm), the confirm is rejected and the
member sees the updated figure rather than being charged it silently.

The waitlist-offer screen shows the offered lodge's name and price and
requires the explicit confirm per owner decision 2.

### Implementation notes (2026-07-03)

**Premise change (upstream #1035, merged 2026-07-03):** upstream decided
a waitlisted booking's creation-time price snapshot is *not* a price
lock — same-lodge offers now reprice the entry at current rates,
membership policy, group discount, and promo validity when the offer is
issued, scoped on this branch to the entry's own lodge. This harmonises
with (rather than contradicts) this ADR: both offer kinds now price at
offer time, cross-lodge offers via the offered lodge's quote with the
confirm-time drift re-check unchanged.

Two behaviours were pinned down during implementation:

- **Promo-bearing entries are excluded from cross-lodge offers.** The
  Context section said promo revalidation would happen at confirm; in
  practice validating the promo at the alternate lodge collides with
  usage-limit counting of the entry's *own* existing redemption, and
  silently dropping the promo would quote a higher price than the member
  signed up for. A waitlist entry with a promo redemption is therefore
  simply never offered cross-lodge — its same-lodge flow is unchanged.
  Lifting this needs an exclude-own-redemption mode in promo validation
  and is left for a follow-up if members actually hit it.
- **Price drift refreshes the stored quote.** When the re-check at
  confirm finds a different price, the rejection also updates
  `waitlistOfferedPriceCents` to the fresh figure, so the offer screen
  shows the price the member can actually accept on retry rather than
  failing forever against a stale quote.
- **Queue positions are counted per-lodge.** Offer *selection* was always
  per-lodge (each freed lodge serves its own queue plus cross-lodge
  opt-ins). The display/email position a member sees is counted the same
  way: only overlapping `WAITLISTED` entries at the *same* lodge count, so
  a member first in their lodge's queue reads position 1 regardless of
  other lodges' queues. This is consistent with the per-lodge queue model
  above and does not conflict with the club-wide *queue-order enum* under
  Configuration (that setting governs cross-lodge ordering policy, not how
  a single lodge's positions are numbered). Amended by #5402: positions are
  no longer counted at each site or stored; one reader in
  `src/lib/waitlist-queue.ts` places an entry in its own lodge's queue by the
  same order the offer pass walks, so under `MERGED` an older opt-in from
  another lodge that named this lodge now counts ahead (as it is offered
  ahead), and a silenced entry is not counted. The three uncalled helpers this
  note once listed (`getWaitlistPosition`, `updateWaitlistPositions`,
  `getWaitlistForDates`) were deleted (`INV-CAP-041`).
- **A lapsed cross-lodge offer passes on at the offered lodge** (#5410,
  `INV-CAP-042`). The pass that re-offers a lapsed place starts just after the
  lapsed opportunity and reaches it last. For a cross-lodge offer only the
  opportunity at the offered lodge is the lapse; the entry's own-lodge
  opportunity is not moved as one. Under `MERGED` the one list rotates, and an
  own-lodge opportunity that was ahead of the lapsed place wraps round with
  everyone else who was. The place is the entry's join time, so the pass starts
  there even when the entry has since been silenced or its own lodge deactivated
  (ALP-1211).
- **A stated exception to `OWN_LODGE_FIRST`: a lapsed offer goes behind the
  opt-ins** (#5410, owner decision 23 Nov 2026). Only the part of the queue
  that held the lapsed offer rotates. The other part keeps its order. The
  lapsed opportunity and any opportunity of another booking whose offer lapsed
  in the same run go after both parts. So if a lodge's
  own member lets an offer lapse and an opt-in from another lodge that fits is
  waiting, the opt-in is offered the place before that member is offered it
  again. The reason: the member has just had their turn, and "own lodge first"
  is there so nobody is overtaken in the queue they joined, not to hand the same
  place straight back to someone who did not take it. It applies to the
  re-offers of that run only; every other pass walks own lodge first as before.
- **Confirm rejects a duplicate stay at the offered lodge.** If Phase 3
  (cancel the waitlist entry) failed on an earlier confirm, the entry is
  stranded in `WAITLIST_OFFERED` with a booking already created at the
  offered lodge; a re-confirm — or an expiry re-offer then confirm — would
  create a *second* booking and payment request for the same stay. Phase 1
  (under the offered lodge's capacity lock) therefore rejects the confirm
  when the member already holds an active booking (any non-cancelled,
  non-waitlist status — `PAYMENT_PENDING` counts) overlapping the offer's
  dates at the offered lodge, excluding the entry itself. The rejection
  carries a `DUPLICATE_STAY` code (surfaced by the confirm route like
  `OFFER_PRICE_CHANGED`); the offer is left intact so the member can cancel
  the duplicate and re-confirm.
- **Only the nights left are offered and booked** (owner decisions 28 and
  29 Dec 2026, #4480, `INV-CAP-044`). Once a night of the stay has passed, the
  offered lodge's quote covers the nights left, and that lodge's setting and
  rules decide the minimum stay. The entry drops its past nights and keeps the
  stored prices of the rest; an entry with a night whose price is not known is
  skipped. A confirm that finds another night has passed books nothing,
  refreshes the stored quote and asks again (`OFFER_NIGHTS_CHANGED`), so the
  create at the offered lodge never receives a past check-in.
- **Event-level offer order is club-wide join order (owner decision
  2026-07-08, #1566).** `OWN_LODGE_FIRST` is applied per candidate — an
  entry's own-lodge opportunity is always considered before any
  cross-lodge opportunity — but *across* candidates the processor walks
  all overlapping entries in global `createdAt` order and stops at the
  first successful offer per event. A slot freed at lodge B can therefore
  be offered first to a globally-older lodge-A waitlister whose own lodge
  had standing capacity; lodge B's own queue is served on the next
  trigger event. Capacity remains checked per lodge (no overbooking) —
  this is purely who is offered first. Accepted as join-order fairness
  across the club, consistent with the `MERGED` philosophy, in preference
  to exhausting the freed lodge's own queue before any other offer.
- **Closure applies to the destination** (owner decision 28 Dec 2026,
  #6128). A closed lodge gets no new offers. Its entries retain join order
  and may still receive offers at open alternatives they named, and can accept
  them. Without one, or with a promo code, they pause. “No emails” pauses all
  offers.
- **The processor serialises club-wide per event (owner decision
  2026-07-08, #1565).** `processWaitlistForDates` acquires every active
  lodge's capacity lock plus the freed, default and candidate home keys,
  including closed homes, in sorted order on each event. The cross-lodge pass
  offers at the freed lodge, so the full lock set keeps candidate
  statuses stable across the pass and blocks cross-call double-offers.
  The cost is throughput only — waitlist events queue behind each other
  club-wide, partly re-serialising what the per-lodge booking locks
  parallelised — and nothing is incorrect. Accepted at club scale in
  preference to a narrowed lock set ({freed lodge} ∪ eligible
  candidates' alternates), which would need careful re-validation under
  lock to stay double-offer-safe. Revisit only with observed contention
  evidence.

### Configuration

`BookingDefaults.waitlistCrossLodgeOrder` (enum, default
`OWN_LODGE_FIRST`) — club-wide, edited from the booking-policies admin
surface. Not per-lodge: queue fairness is a club policy.

## Consequences

### Positive

- Members near-indifferent between the lodges fill freed beds sooner;
  the club carries fewer empty beds on full nights.
- No behaviour change for anyone who does not opt in, for single-lodge
  clubs (the opt-in UI never renders), or for same-lodge offers.
- The dangerous parts — repricing, promo revalidation, split handling —
  reuse the hardened creation path instead of a parallel mutation path.

### Negative

- An accepted cross-lodge offer produces a new booking id: links in
  older emails point at the cancelled entry (which will reference its
  replacement), and reporting sees a cancelled entry plus a new booking
  rather than one continuous record.
- Offers can go stale two ways (capacity and price); the price-recheck
  rejection adds a retry loop the member experiences as friction, chosen
  deliberately over silent repricing.
- The processor becomes mode-dependent; both modes need test coverage.

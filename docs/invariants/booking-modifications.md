# Booking Modifications

Audience: Developer, Agent.

Prefix defined in this file: **`INV-MOD`** — what an edit to an existing booking
may change, what it must keep, how nights and prices are re-derived, and which
policies a modification is still held to.

Read this file when you are changing how an existing booking's dates, party or
price are edited.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

The source's `## Booking Modifications` section also carried adult-member
hosting, booking requests, subscription-lockout pricing, policy exceptions and
additional-payment chasing. Those live in their own files under the same index
heading; this file holds the modification rules themselves.

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines were added.

## INV-MOD-001

Booking changes must not orphan or desynchronize:

- Guests and per-guest stay ranges
- Payments and PaymentTransaction rows
- Refunds and member credits
- Xero invoices, payments, credit notes, and object links
- Bed allocations
- Audit records
- Emails and notification state
- Waitlist and capacity decisions

## INV-MOD-002

Positive deltas, negative deltas, credits, refunds, and additional payments must
remain traceable to the original booking and modification event.

## INV-MOD-003

A modification price increase whose Stripe intent creation fails transiently is
never lost silently (#1358, F29): every additional-intent flow routes through
the shared helper whose failure path enqueues a durable
`CREATE_ADDITIONAL_PAYMENT_INTENT` recovery operation keyed one-per-modification
with the same modification-scoped Stripe idempotency key and request
(`INV-MOD-060`), so the replay collects exactly once; exhausted retries alert
the admins with the member, booking, and amount, and stalled or exhausted
queues surface through the recovery health checks. The recovery processor is
execution-time honest about lifecycle: a booking CANCELLED after the
modification completes the operation WITHOUT minting an intent —
cancellation already tore down its additional intents, and
recovery must never resurrect a retired collectable or re-arm the parked
supplementary Xero operation for money that must not be captured (the
stale-WAITING_PAYMENT reaper retires that op). A replay that DOES mint also
completes the accounting half the inline attempt deferred (#3181): it points any
already-waiting supplementary Xero operation at the recovered intent AND raises
the invoice for edits where the inline dispatch queued none, because an edit with
no intent has nothing to invoice against and skips the queue entirely. Without
that, the deferral had no later; the member could pay a request the club's
accounts had never recorded. It bills the `BookingModification`'s own signed
components, so an automatic completion and an operator's
`QUEUE_SUPPLEMENTARY_INVOICE` repair bill the same figure, and it queues no
second invoice because the anchor-scoped enqueue owns that decision. Whether the
edit HAD an invoice to supplement is the edit's own answer, frozen on the
recovery row (`PaymentRecoveryOperation.hadIssuedXeroInvoice`) rather than
re-derived at replay time: a booking whose primary invoice is minted after the
edit is billed for the edit BY that invoice, so a re-derivation would raise a
second ask for the same money. Not recorded means not raised.

## INV-MOD-060

- **An ordinary edit's price ask is one Stripe request, whichever of its door
  and its recovery replay sends it** (#4036). Stripe refuses a key replayed with
  other parameters (`idempotency_error`), and a refused replay never asks the
  member. Both plan it with `planOrdinaryAskMint`: the door's key, or that key
  naming a re-derived amount; the amount; and metadata whose reason is the
  door's, named by the key frozen on the recovery row
  (`ordinaryAskReasonForStripeKey`), so an old door's row replays too. Each
  door's key and reason are spelled once (`ordinaryAskDoorRequest`), derived
  together from the door, and never renamed. Both resolve the customer one way
  (`resolveAskCustomerId`), an organisation included. Ledger rows keep their
  own reasons.
- **A refused replay adopts an unrecorded, unpaid intent that matches this
  ask** (`mintOrdinaryAskIntent`): this booking, an additional ask by this
  door's reason, never the runner's (no-door rows never adopt) (#4079), this amount and currency, on
  no ledger row, created from five minutes before the recovery row to 60
  seconds after it, which also bounds the scan. It fails closed (retry, then
  alert, `INV-MOD-003`) when none or several match, the scan stopped at its
  bound, or another in-flight recovery of the booking
  (`isPaymentRecoveryOperationInFlight`) could own the match. So a later door's
  intent is never taken; the cost is that a drifted customer can exclude the
  runner's earlier door-reason intent, which then fails closed. Adoption leaves the
  payment's customer as it was. The door's own mint looks nothing up.
- **An edit's ask row is never written over another edit's**: the ask write
  refuses, atomically, a row naming another `bookingModificationId`, and the
  runner also refuses an adopted intent that any row holds. That refusal ends
  the runner's recovery at once, cause named, one alert (#4081, `INV-PAY-092`).
- **Not** a review charge (`INV-PAY-112`) or a re-issued ask (`INV-PAY-120`).

## INV-MOD-061

- **An edit's card refund is one Stripe request, whichever of the edit and its
  recovery replay sends it** (#4101, #1507). Stripe refuses a key replayed with
  other parameters (`idempotency_error`), so a refund Stripe made but the app
  never recorded recovers only if the replay sends the original body.
  Each edit door's prefix and reason are spelled once, in
  `BOOKING_MODIFICATION_REFUND_DOORS` (`booking-modification-refund-doors.ts`, #4992); a
  caller names its door, never a prefix. The edit's transaction stores the
  door's prefix on its recovery row, `executeBookingModificationRefund` stamps
  the reason `bookingModificationRefundReasonForKeyPrefix` gives that prefix,
  and the replay rebuilds the reason from the stored prefix. A new door adds
  its row there.
- Before #4101 each caller passed its reason by hand and the guest-acceptance
  re-price's prefix was missing, so its replays died on `idempotency_error`
  although Stripe had refunded. Such a dead row is flagged **Stripe may have
  refunded** (`lastErrorSuggestsStripeMayHaveRefunded`).
- Enforced by `modification-refund-replay-reason.test.ts`, which finds every
  caller, and by the per-prefix replay rows in `payment-recovery.test.ts`.

## INV-MOD-062

- **An edit settles only the figures its preview showed the member** (#4924,
  #5238). The preview (`modify-quote`) returns `quotedFigures` (new final
  price, price difference, change fee, net charge before any unpaid-ask
  offset) and the panel sends them back unchanged on Save. Each writer compares
  them with its own figures before its first write: `modifyBookingBatch` on the
  post-lock re-read, `modifyBookingDates` before any settlement, and the admin
  date shift against a no-money edit at the stored price. Any difference
  refuses with 409 `EDIT_PRICE_CHANGED` carrying the fresh figures and writes
  nothing: no booking, payment, credit, Xero or email row, no Stripe call.
- **A linked move binds every booking it moves** (#3232). The offer carries
  each booking's `quotedFigures`; accepting sends the primary's as
  `quotedFigures` and the others' as `linkedQuotedFigures`, keyed by booking.
  Each booking's save compares its own in the one transaction, so a moved price
  on either rolls back both, and the refusal carries the fresh offer as
  `linkedMove` for the member to answer again (none when the move would no
  longer touch another booking).
- **A save without figures is refused** (owner decision, 20 Nov 2026, #5238).
  `PUT /api/bookings/[id]/modify` and `/modify-dates` answer 409
  `EDIT_FIGURES_REQUIRED`, "please reload", before any service runs, as they do
  for a move-both acceptance without `linkedQuotedFigures`. Officer callers with
  no preview (exception approval, change-request execution) call the services
  directly and price afresh.
- The save's request schema is the preview's, extended with save-only answers
  (`batchModifySchema` in `booking-modify-request.ts`), and one predicate,
  `isDateOnlyOverrideViolation`, refuses a date-only override at both doors.
- Enforced by `booking-modify-quoted-figures.test.ts`, the
  `modify-quoted-figures` and `modify-dates-quoted-figures` route suites,
  `booking-linked-date-move-service.test.ts`, the panel's
  `edit-booking-panel-save-figures`, `-price-changed` and `-linked-move`
  suites, `modify-quote-figures-census.test.ts`, and
  `edit-quoted-figures.realdb.test.ts`, which crosses a fee band between
  preview and save at both doors on PostgreSQL and proves nothing was written.

## INV-MOD-064

- **A reduction settles only the split its preview showed** (owner decision,
  27 Nov 2026, #5516). `quotedFigures` (`INV-MOD-062`) also carry the
  unpaid-ask offset; what is left of the reduction as a refund or as account
  credit (`refundOfferCents`, `creditOfferCents`: the settlement options' two
  arms, whichever the member picks); and the applied credit given back
  (`appliedCreditGiveBackCents`, #3809). All 0 on an increase or a no-money
  edit. `quotedRefundRoute` binds where the money goes (card, bank transfer, held for
  a dispute, the organiser, or nowhere), so a dispute opening refuses too. The
  preview and both writers read them through one function,
  `readEditQuotedFigures`, off the edit's one unpaid-ask read and its
  settlement options; the writers compare them before settling. So a refund
  tier crossed at an unchanged price, or an unpaid ask raised or paid since the
  preview, refuses with 409 `EDIT_PRICE_CHANGED` and writes nothing, as a moved
  price does. The settlement's own re-reads, the give-back under the member
  credit-ledger key and the dispute hold, must match too (`settledAsQuoted`);
  the give-back's card basis is the options' (`reductionCardBasisCents`).
- Price-only figures, from a page served before this rule, read as none, so
  that save gets the `EDIT_FIGURES_REQUIRED` reload refusal.
- A finished-stay correction (untiered give-back) refuses figures at entry.
- A work-party correction (`INV-MOD-063`) hands the edit no figures. It binds
  the offset, the edit's `quotedRefundRoute` and what actually settles (the
  method, refund, credit and give-back) after the edit, in the same
  transaction, so a refusal rolls the settlement back. A dispute hold refuses
  it where money comes back.
- Enforced by `booking-modify-quoted-figures.test.ts`, the
  `modify-quoted-figures` route suite, `work-party-booking-correction-guards.test.ts`,
  `work-party-booking-correction.realdb.test.ts`, the panel's `edit-booking-panel-price-changed` suite, and
  `edit-quoted-figures.realdb.test.ts`, which crosses a refund tier, moves the
  applied credit, pays the unpaid ask or opens a dispute between preview and
  save at both writers on PostgreSQL.

## INV-MOD-004

Per-guest stay ranges must sit inside the parent booking's checkIn/checkOut
envelope (both are half-open night ranges per the stay-boundary invariant in
"Booking Dates And Capacity"). A range written from explicit nights starts on
the earliest night and ends the day after the latest, whatever order the rows
arrive in and whatever gaps they hold: `deriveStayEnvelopeFromNights` in
`src/lib/stay-envelope-from-nights.ts` [INV-DATE-012] is the one definition
the create and modification writers share. A guest stay range outside the
current envelope is not rejected —
it auto-expands the booking's dates (issue #713). So when the booking editor
sends night sets and the typed dates change, `fitPartyNights`
(`src/components/edit-booking/fit-guest-nights.ts`) refits every guest's nights
to those dates. Nights outside go. Everyone who held the stay's first or last
night gains extensions at that end, keeping interior gaps. If a shortened end
is empty, the same guests cover it. An end nobody held gains nothing. A guest
left with no nights gets the full new stay (ALP-1311). The database enforces the
envelope as a safety net with deferred constraint triggers
(`BookingGuest_stay_range_within_booking`,
`Booking_dates_consistent_with_guests`) that validate at COMMIT, so a
transaction may widen guest rows before the parent booking row; only the
committed state must satisfy the invariant. The modification services call
`assertBookingEnvelopeInvariants` (`SET CONSTRAINTS … IMMEDIATE`) as the last
statement of their transactions so a violation is attributed to the calling
service rather than surfacing as an anonymous commit failure; the modify
routes recognise the constraint errors via
`isBookingEnvelopeInvariantViolation` and return a clean 500 instead of
leaking raw trigger text to the client.

## INV-MOD-005

Nightly prices lock at booking time: every edit path — batch modify, date
change, guest add, single-guest removal, and the modify-quote preview — prices
only the changed guests/nights at current season rates. A night a guest
already bought keeps the price stored on its `BookingGuestNight` row, so a
season-rate change between booking and edit never rolls into unchanged nights
(adding one guest costs exactly that guest's price; removing one returns
exactly theirs, policy permitting). Edits also price each untouched guest over
exactly the night set they hold (#1093): a partial-stay guest never grows
phantom nights because an unrelated guest was added or removed. A booking date
change without explicit stays for guests resets every guest — partial stays included —
onto the full new range (the batch-path policy) and re-syncs their
`BookingGuestNight` rows to the newly priced nights, and a guest added mid-life
gets night rows at creation so later edits honour the prices they joined at.
The waitlist offer reprice is the other deliberate exception: an offer re-bases
the whole booking at current rates before the member confirms, and the offer
email states that price. A failure inside that reprice degrades to the stored
snapshot; the one step outside its degrade block is the promotion build-up
recorder (`INV-MONEY-029`), whose refusal fails the sweep transaction instead. Legacy guests without stored night rows price at
current rates; a one-off backfill migration (#1098) synthesised rows for
pre-#713 guests on live, non-quote-priced bookings (stored price split evenly
across the stay envelope, integer cents, remainder on the first night), so
that fallback now covers only quote-priced bookings — already protected by
the #1032 edit block — and rows created outside the app.

**Superseded by INV-MOD-028 (#3031, #3166 and #4317).** The last sentence's
"legacy guests without stored night rows price at current rates" no longer holds
on any edit path: every held night is valued from the guest's stored total
(`valueStrandNights`), and no edit parks. Everything else here stands, including
current-rate pricing for a night an edit genuinely buys.

## INV-MOD-006

Every edit path passes the default group discount into pricing exactly as
creation and the waitlist reprice do (#1095), and locks win over the discount:
a night a guest already bought keeps its locked (discount-inclusive) price, so
a party dropping below the minimum on removal never loses a discount it
bought, and the discount applies only to newly priced nights — a guest added
to a qualifying party, or nights a date change adds. Eligibility is per night
and per party size on that night: a partial-stay guest's absent nights do not
count toward the minimum. The modify-quote preview prices with the same
config so previews match what the mutating paths charge. The guest-add route
therefore prices the whole post-add party in one pass — the added guest's
stored price and night rows are their slice of the combined breakdown.
**Every edit path means the in-progress planner too** (#2756): it priced each
guest alone with no config, so the party size the rule saw was always one and a
night an edit to a stay already under way BOUGHT carried no discount while the
same night bought a day earlier did. It now prices the party in one pass per
window, and the same two rules govern which nights move — locks win, and only
newly priced nights are discounted. INV-MOD-025, which is
`buildInProgressGuestRangePlan`'s own rule, states how — and states the property
that keeps it safe: a night the guest keeps is valued identically on both sides of
the edit, so no held night is re-rated when the party crosses the minimum in
either direction.

**"Passes the discount into pricing" includes the season's `type`, and every edit
path had been failing that half in silence** (#2756). `summerOnly` is `true` by
`prisma/schema.prisma`'s default, by `DEFAULT_GROUP_DISCOUNT_SETTING` and by the
admin section's own default, so `isGroupDiscountApplicable` tests
`findSeasonForDate(night, seasons)?.type === "SUMMER"` for the configuration a real
club is most likely in. `SeasonRateData.type` is optional, and all five edit paths
— the modify quote, the modify apply's `loadActiveSeasonRates`, the guest-add
route, the date-modification service and the guest-removal service — hand-rolled a
four-key season literal that omitted it, while every creation path mapped through
`toSeasonRateData` and carried it. So a default-configured club had its booking
discounted when it was made and **every later edit priced at the full rate**,
whichever planner ran: the parity this invariant asserts was false in exactly the
direction that costs the member money, and no test could see it. All season
loading now goes through `toSeasonRateData`, which is the ONLY production mapping
by census, because a second one is free to drop the field again and the type system
cannot object. Correcting this changes prices on ordinary (not-in-progress) edits
too at any summer-only club with the discount enabled — it is the same defect, not
a separate one, and the fix could not be confined to the in-progress branch
because both branches read the same season array.

The **substitution's two consequences** reach every path this invariant covers,
including the in-progress planner since #2756: a `rateMembershipTypeId` whose rows
are dearer than `NON_MEMBER`'s makes a qualifying night cost MORE, and a
substituted type with no row for some age tier in some season throws where the
guest's own type would have resolved. The admin group-discount route validates
neither. Members are never affected (only `NON_MEMBER_DEFAULT` is substituted —
INV-MOD-007).

Since #2770, **"the default group discount" an edit path passes means the value
`toEditTimeGroupDiscountConfig` resolves**, which is absent when the club has
switched `GroupDiscountSetting.applyToEdits` off — the one club-controlled
qualification on this rule, stated in full as INV-MOD-026. Nothing else here
moves: every edit path still passes the SAME resolved value, both planner
branches included, and locks still win over it in both states of the switch.

## INV-MOD-027

A booking officer may price a guest who is **currently on the club's non-member
rate** at the club's own member rate instead, as a recognised member of a partner
lodge, and that election changes the RATE and nothing else (Other Lodges epic,
follow-up to #2749; eligibility widened by #2978).

`Booking.otherLodgeId` names the partner lodge for the whole booking;
`BookingGuest.otherLodgeMember` is the per-person opt-in. A flagged guest
resolves to the built-in `FULL` type's rate rows with `rateSource`
`OTHER_LODGE_MEMBER`, at that guest's own age tier — resolved in
`resolveGuestRateMembershipTypes`, the one gate every pricing path already
passes through (INV-MOD-007), so no write path can be missing the rule.

The rest of the election: who may be elected `INV-MOD-029`; the tick withheld
under every lockout mode `INV-MOD-030`; the eligibility predicate
`INV-MOD-031`; what the flag records `INV-MOD-032`; the quote-priced exemption
`INV-MOD-033`; the end state and the locks `INV-MOD-034`; the gates and the
refusals `INV-MOD-035`.

## INV-MOD-029

**WHO MAY BE ELECTED IS A RATE QUESTION, NOT AN `isMember` QUESTION (#2978).**
The eligible set is everyone the club currently charges its non-member rate, and
that is NOT the same as everyone with `isMember` false: a non-member contact
created by book-on-behalf and later re-added through the member-guest finder
carries `isMember` true while resolving to the built-in `NON_MEMBER` type, and
those people are exactly who a reciprocal rate is for. `resolveOtherLodgeRateEligibleGuestIds`
(`src/lib/membership-type-policy.ts`) is the single answer: the edit panel decides
which rows get a tick box from it, and `resolveOtherLodgeRateElection` refuses a
tick on anybody outside it, so the screen can never offer a control whose save is
refused.

**One class is excluded on purpose: a member who owes this club a season
subscription.** Under `NON_MEMBER_PRICING` they are `isMember` with
`NON_MEMBER_DEFAULT` — the same rate source a true non-member carries,
deliberately, so the group discount treats them alike (see the note in
`resolveGuestRateMembershipTypes`) — so the rate source alone cannot separate
them and `isMember` plus the unpaid set does. Electing them would restore the
member rate and silently undo a lockout the club configured on purpose, which is
a money outcome, so both the API boundary and the rate resolver refuse it.

## INV-MOD-030

**Owing the subscription withholds the tick under EVERY lockout mode** (owner
decision, 21 Aug 2026). It is not conditional on the club having chosen
`NON_MEMBER_PRICING`: the fact that matters is the debt, not the club's chosen
response to it, and `MembershipLockoutSettings.mode` defaults to `HARD_BLOCK`, so
a mode-gated rule would have left the DEFAULT configuration offering the club's
own member rate to an unpaid member on a `NON_MEMBER_RATE` membership type.
`NO_BLOCK` was considered and deliberately included. In code the two questions
are separate functions on purpose: `resolveMemberIdsOwingSubscription` answers
"do they owe us one" for the OFFER, and the mode-gated
`resolveUnpaidSubscriptionRepricedMemberIds` answers "does the club charge them
non-member rates" for the REPRICE. Nothing about the offer rule moves money on an
existing booking: a flag already stored keeps pricing exactly as it did.

The officer is told the tick is withheld and why (see
[the booking officer's guide](../guides/bookings.md) and
[Subscription lockout](../guides/subscription-lockout.md)); the way to apply the
reciprocal rate to that person is to settle their subscription, not to work
around the rule here.

## INV-MOD-031

**Eligibility answers `bookingBehavior === "NON_MEMBER_RATE"`, not
`!== "MEMBER_RATE"`.** The third value, `BLOCK_BOOKING`, means "may not book at
all", which is not "is on the non-member rate"; the looser test admitted it, and
was unreachable only because `assertMembershipTypeBookingAllowed` refuses such a
guest earlier in every pricing path. A money fence must not depend on an
unrelated guard continuing to exist.

## INV-MOD-032

**A stored flag records what was CHARGED, never what was asked for.** The
election fence is judged against the stored booking rows while pricing is judged
against the proposed rows, which the `INV-MOD` placeholder→member link has
already rewritten — so a request that links a placeholder to a member and ticks
them passes the fence while pricing correctly resolves the member's own type.
`applyGuestChanges` therefore writes `otherLodgeMember: true` only for guests the
pricing pass resolved to `OTHER_LODGE_MEMBER`
(`PricingResult.otherLodgeRatedGuestIds`), while an untick always clears the flag
— gate the clear and a stale flag could never be removed. For the same reason an
election is never price-preserving: it may not take the identity-only pricing
echo, which would write the flag without running the rate resolver at all.

**`isMember` is never written by this election, permanently and deliberately.**
The tick records that somebody is a member of ANOTHER club and says nothing about
their standing in this one, so adult-member hosting (`INV-HOST`), the non-member
hold, split bookings, `Booking.hasNonMembers`, the member-guest subscription gate
and member-only promotions all keep seeing exactly what they saw before it.
Only the rate resolver reads the flag, which is what confines the blast radius to
price — and the resolver re-checks eligibility itself, so a row that somehow
carries the flag without qualifying still resolves through the ordinary rules.
The API refusal is the first fence, not the only one.

## INV-MOD-033

**An election-only edit is EXEMPT from the quote-priced edit block, on both the
preview and the save** (owner decision, 21 Aug 2026). A booking converted from a
public request is quote-priced: its guest rows carry a split of a total an
officer negotiated, and `QUOTE_PRICED_EDIT_BLOCK_MESSAGE` normally refuses any
edit that would disturb that basis. The tick is exempted because it does not
renegotiate anything — it records that somebody belongs to a partner lodge and
applies the rate the club has already agreed to give such people. That is the
same character as the `INV-MOD` placeholder→member link, which was exempted
first and is the precedent this follows. **This was decided, not overlooked.**

The exemption is **election-ONLY**, and that fence is what makes it safe: pair
the tick with a date move, a guest added or removed, a per-guest stay range or a
promotion and the block applies again in full, because those genuinely do move
the negotiated basis. Every guest the election does not name keeps their locked
split price, since only the ticked and unticked rows have their locks cleared.
It is officer-only, matching the resolver's own admin refusal.

**One predicate answers it for both paths**
(`requestIsOtherLodgeRateElectionOnly`), and that is deliberate rather than
tidiness. The preview and the save each used to carry their own hand-written
list of disturbing fields — and the save's list did not exist at all, so an
election-only edit on a negotiated booking previewed 200 and then saved 400, on
precisely the bookings these guests arrive through. Two lists drift; one cannot.
For the same reason an election never takes the identity-only price-preserving
echo: that path writes the flag without running the rate resolver, so the tick
would land and the money would not move.

## INV-MOD-034

**The election is an END STATE, and the guests whose flag CHANGES are exactly the
guests whose locked nights are cleared.** `resolveOtherLodgeRateElection`
(`src/lib/booking-other-lodge-rate.ts`) is shared verbatim by the modify-quote
preview and by `prepareGuestPlan` on the save, so the rows the officer was quoted
are the rows the save reprices and the flags it writes. Clearing the locks is
load-bearing in BOTH directions and for the reason INV-MOD-005 gives: a ticked
guest whose nights stay locked at the non-member price never reaches the member
rate, and an unticked guest whose nights stay locked at the member price never
leaves it. A guest whose flag did not change keeps their locks, so an unrelated
edit reprices nobody. Because the locks are cleared, the guest is correctly
re-snapshotted under INV-MOD-010 and the Xero hut-fee line follows the rate.

## INV-MOD-035

**The gates are admin-only, non-member-only, and lodge-required**, enforced in
the shared resolver rather than at each call site: a member self-service request
that carried the fields is refused 403 however it reached the resolver, a tick
naming a member of this club is refused, and a tick with no lodge behind it is
refused so no booking can carry a member-rated guest with no club recorded
against them. Clearing the lodge clears every tick with it.

**It is refused on an in-progress (mid-stay) edit**, on the same evidence as the
#2337 link (`GUEST_MEMBER_LINK_IN_PROGRESS_MESSAGE`): `buildInProgressGuestRangePlan`
prices the STORED guest rows rather than the election-modified pricing rows, so a
mid-stay election would stamp the flag and settle $0. Preview and save refuse
identically, so the officer sees the refusal rather than a phantom $0 quote.

**#3214's refusal on an edit that parked the money is gone** (#4317): no edit
parks, so a pre-check-in edit honours the election like any other.

## INV-MOD-026

A club decides whether a booking **edited later** earns its group discount on
the nights that edit newly buys, and that decision is one stored value governing
every edit path (#2770, owner decision on #2756, 10 Aug 2026).
`GroupDiscountSetting.applyToEdits` is the switch — it belongs to the discount,
not to a code path — and `toEditTimeGroupDiscountConfig` in
`src/lib/policies/booking-route-decisions.ts` is the only place it is applied.
Every edit path resolves its config there and nowhere else: the ordinary planner
(`calculateModifiedPricing`), the date-modification service, the guest-add
route, the single-guest-removal service, the modify-quote preview — whose answer
must be the one the save path then charges (#1095) — and the promo-code validator
when it is previewing an edit rather than a first purchase. **The in-progress
planner is covered by those same resolutions rather than by a sixth one**: since
#2756 both `calculateModifiedPricing` and the modify-quote route read the setting
ONCE and hand that one gated value to `buildInProgressGuestRangePlan` and to the
ordinary pricing pass alike, so the two planner branches cannot disagree about a
night's price. There is deliberately no second gate, because the defect this
switch was added alongside was one planner reading a different config from every
other path (#2756) — a two-tier price for the same night at the same club — and
one chokepoint is the only shape that stays true as paths are added.
`group-discount-edit-switch-census.test.ts` scans the tree and fails the build
when an edit path resolves the discount through the creation mapper
(`toGroupDiscountConfig`) instead, when any caller of
`buildInProgressGuestRangePlan` is not a declared edit path, and when any file
outside the mapper home hand-rolls a group-discount config literal instead of
calling a mapper at all — the shape that hid the promo-code validator from the
#2756 census. The two mappers differ by one boolean and nothing in the type
system can tell a mistake from a choice.

**The default is ON, and the default is what every club already had.** Every
edit path already passed the discount into pricing (INV-MOD-006), so the column
defaults to `true`, the migration installs that constant default on the existing
singleton row, and no club's prices move because the switch exists. Turning it
off is a deliberate club act.

**Off is the absence of a discount, not a second discount rule.** The mapper
returns `undefined`, so the nights an edit buys travel the same code path, with
the same absent config, as they do at a club that never enabled the discount at
all — which is what makes an off club price byte-identically to today's
undiscounted answer rather than approximately.

**Neither state re-rates a night anybody already bought.** A night a guest holds
carries its stored `BookingGuestNight.priceCents` as a locked price
(INV-MOD-005), and pricing honours a lock regardless of any config passed here,
so flipping the switch — in either direction — changes no price already charged
and reprices no history. The one place the switch is observable on a night
nobody is buying is the degradation INV-MOD-005 and INV-MOD-025 already name: a
legacy guest with no stored night rows prices at current rates, and with the
switch off those rates are undiscounted. That is the club's stated intent for
the edit rather than a reprice — no stored price is overwritten — and it is why
the removal service is gated with the rest rather than left on the creation
mapper: one value per edit is the invariant, so a club cannot have its add
priced one way and its removal another.

**A first purchase is not a later edit, and is not gated.** Booking creation,
the public quote, a group booking, a school or booking-request approval, and the
waitlist offer reprice that re-bases a booking at current rates before the
member confirms all keep using `toGroupDiscountConfig`. None of them is an edit
to nights somebody already holds; the offer email must quote the price the
confirm will charge, and the switch is about what an edit *adds*.

**When it is off, the quote says so — but only when the discount would otherwise
have reached this stay.** The modify-quote response carries
`groupDiscountEditNotice`, and the edit panel renders it beside the number in the
same slot as the subscription-rate notice. It is non-null only when the club runs
a group discount, has switched it off for edits, AND the same edit priced through
the ungated creation mapper would actually have been discounted — so an officer
editing a party below `minGroupSize`, or a winter stay at a `summerOnly` club, is
not told a discount was withheld from a number that would have been identical
either way. That makes the notice quote-level rather than club-level, which is
what D2 asked for: it explains a number that went up. The mutual exclusion still
holds — a response can never carry both the notice and a group discount — because
the switch remains the outer condition. The admin control states the policy where
it is set, so the person who turned it off can see what they turned off.

## INV-MOD-007

Hut nightly rates are keyed by membership type, not a member/non-member boolean
(#1930, E4). `MembershipTypeSeasonRate` holds one rate per `(season, membership
type, ageTier?)`: each `MEMBER_RATE` type carries its own rows, non-members
price via the built-in `NON_MEMBER` type, and `NON_MEMBER_RATE` (except
`NON_MEMBER`) and `BLOCK_BOOKING` types carry **zero** own rows — the resolver
never consults them (testable invariant). A type prices per age tier when
`ageGroupsApply` is true, or from a single `NULL`-ageTier flat row when false;
the engine prefers an exact tier row and falls back to the flat row. The rate
resolver classifies every guest as `OWN_TYPE` (a `MEMBER_RATE` member on their
own rows), `NON_MEMBER_DEFAULT` (a true non-member on the `NON_MEMBER` rows), or
`TYPE_POLICY_FORCED` (a member whose type forces the non-member rate, priced on
the `NON_MEMBER` rows). A missing rate for a type × in-scope season is a hard
throw at pricing, plus an early warning on the Hut fees section of Admin → Fees & booking rules → Fees
and on setup readiness — warnings only: neither invents a rate, substitutes zero
or inherits another type's amount, and no write surface saves a zero-cent row
nobody entered. Which types owe rows, and which seasons are in scope, are asked
in one place, `membership-type-rate-coverage.ts` (#2933);
`rate-bearing-membership-type-census.test.ts` fails only an inline re-spelling of
the rate-bearing disjunction. `NON_MEMBER` and `FULL` owe rows whatever their row
says — the engine resolves them by key, so neither archiving nor a
booking-behaviour edit retires them; other archived types are out of
scope. Season scope
compares calendar dates against the club's today (`INV-DATE-019`), never the
current instant. The group discount no longer
flips a boolean: it substitutes `GroupDiscountSetting.rateMembershipTypeId`
(seeded to `FULL`) **only** for `NON_MEMBER_DEFAULT` guests, so members keep
their own type's rate and `TYPE_POLICY_FORCED` members are excluded — the two
load-bearing behaviours the old flip preserved.

## INV-MOD-008

A fourth way to reach `NON_MEMBER_DEFAULT` arrived with #2543: under
`NON_MEMBER_PRICING`, a member whose season subscription is required but unpaid.
That class resolves `NON_MEMBER_DEFAULT` **and not** `TYPE_POLICY_FORCED`, so the
group discount treats them exactly like a real non-member. The distinction is
money, not taxonomy: `TYPE_POLICY_FORCED` is excluded from the substitution, so
labelling the reprice that way charged the repriced member the raw `NON_MEMBER`
rate on every discounted night while the genuine non-member beside them paid the
substituted (`FULL`) rate — 2400 c/night against 1000 c/night on the seeded
fixture, i.e. 2.4x the rate the club actually charges non-members on that booking,
and an outcome where the member is better off if the club deletes their membership
record. The owner's rule is "priced at non-member rates", so they are priced at the
rate a non-member pays. `TYPE_POLICY_FORCED` itself is untouched — a membership
type the club deliberately configured onto non-member rates stays outside the
discount, exactly as #1930 decided.

## INV-MOD-009

**Membership, not the subscription, gates member-only promotions.** A repriced
member keeps `isMember = true`, and `selectPromoDiscountGuests` filters
`memberGuestsOnly` promotions on that flag, so a repriced member remains eligible
for a member-only promo and can therefore pay LESS than the non-member beside them.
That is deliberate and stated rather than incidental: their MEMBERSHIP is intact and
in good standing — only the subscription is unpaid — and the owner's rule speaks to
rates, not to member benefits. A club that wants the promotion withheld too should
say so; the change would be to gate the predicate on `rateSource` rather than
`isMember`, which is a separate decision about member benefits and not part of the
repricing rule. Pinned by a test, so the behaviour cannot drift silently either way.

## INV-MOD-010

Every priced guest stores a `BookingGuest.rateMembershipTypeId` snapshot — the
type whose rows priced it (the resolved type, never the per-night discount
substitution). Xero line building reads the snapshot to pick the hut-fee item
code. The snapshot is **not** write-once: modify/reprice flows (waitlist offer
reprice, date change, guest add/removal) recompute and overwrite it for
repriced guests alongside `priceCents`; a guest who **keeps any locked night** keeps
both its price and their stale snapshot untouched
(`rateSnapshotUpdateForRepricedGuest`, applied on the batch-modify, date-change and
single-guest-removal writes). That guard is what makes the promise true rather than
aspirational: the snapshot is per GUEST, the locked prices are per NIGHT
(`BookingGuestNight` has no rate-type column), and Xero resolves ONE item code per
guest and applies it to every night run of that guest even though runs are split by
price change. So overwriting the snapshot on a stay that mixes locked and
newly-priced nights posts the locked MEMBER-rate nights under the newly resolved
NON_MEMBER item code. #2543 made this the ordinary case for any unpaid member editing a
booking in a `NON_MEMBER_PRICING` club. The residual, stated plainly, is that such a
guest keeps the OLD item code for the newly priced nights too — the same direction
the locked price itself takes, and the only per-guest answer available until an item
code can be resolved per night run. A guest whose locked prices were deliberately
CLEARED (the #2337 placeholder→member link, which reprices the whole stay) has no
kept locked night and is correctly re-snapshotted. A `NULL` snapshot (pre-refactor booking) falls
back `isMember → FULL / NON_MEMBER` forever. Because the day-one fan-out
backfill copied the old member rows/codes to every `MEMBER_RATE` type and the
non-member rows/codes to `NON_MEMBER`, existing bookings and invoices resolve
byte-identically under the new key.

## INV-MOD-011

Every booking-reduction path — batch modify (`removeGuestIds`/date change),
single-guest removal (`DELETE …/guests/[guestId]`), and date change
(`modify-dates`) — returns member money limited by the same cancellation-policy
tier for the days until check-in, folding any change fee into the net delta, and
requires the member to elect a card refund or account credit whenever a captured
payment makes a settlement returnable. No reduction path refunds the full price
delta outside the policy (after [INV-PAY-120]). Not an edit, a guest's acceptance re-pricing promo
codes returns its whole reduction as paid, credit included, untiered and
unasked (`INV-MONEY-038`, D-3813-5; by hand via `INV-PAY-117`). A request against
a booking with a captured payment that omits the settlement election is rejected
rather than defaulted. A self-removal or consent decline never carries one,
whatever it sends: the owner or an admin elects, or the expiry sweep takes
account credit (D-15).

Applied credit is held to the same tier (#3809, owner decision A). On a PAID
or COMPLETED booking, the part of the reduction the captured money's basis
cannot return - all of it with nothing captured - is given back from the
applied credit, capped at it, tiered by the card tier with the fixed fee once,
card-first (`calculateAppliedCreditRestore`), through `giveBackAppliedCredit`
(`INV-PAY-113`), with no election. A booking paid by card and credit gets what
an all-card one would. The member's credit-ledger key is taken before any
`Payment` row write; the mirror then falls to the ledger's figure. In Xero the
give-back is always an invoice-allocated note of its own, worded as account
credit and scoped; edit notes wait for the deallocation. Every guest-removal door, the
consent decline and expiry included, queues that Xero leg. The quote and the
"Booking Modified" email state the amount. A booking still owing (CONFIRMED or
PAYMENT_PENDING) gives nothing back: its reduction lowers what it owes.

## INV-MOD-012

A pre-payment reduction can drop `finalPriceCents` BELOW the account credit
already applied at booking-create (F20, #1887). Every modification apply path
that reprices (batch modify and single-guest removal via
`applyLifecycleTransitions`, date change via its own settlement block) re-derives
the applied credit in-transaction, under the member-credit ledger lock, and
refunds the over-consumed slice back to the member (an append-only positive
`BOOKING_APPLIED` offset that nets the applied credit down to the new price and
returns the excess to the member's balance). The zero-dollar auto-pay decision
then keys on the EFFECTIVE (credit-reduced) price, not raw `finalPriceCents`,
mirroring booking-create: a reduction that lands the booking fully
credit-covered auto-confirms it at $0 instead of dead-ending as unpayable at the
card-intent guard (which rejects `effectivePriceCents <= 0`) with the member's
credit over-consumed. The clamp is gated on the LEDGER (a cheap unlocked
`deriveBookingAppliedCreditCents` read) plus a pre-payment status
(PENDING/PAYMENT_PENDING), NOT the payment's `creditAppliedCents` mirror (F1,
#1887): a CARD booking has no `Payment` row until it requests a card intent, so
the mirror gate missed exactly that surface and left the booking dead-ending
unpayable with credit over-consumed. A no-credit modification reads the ledger
once, finds nothing, and never takes the member-credit lock or writes a row —
byte-for-byte unchanged. The clamp is idempotent under transaction re-drive.

## INV-MOD-013

A modification under review does NOT refund credit or auto-$0-pay until
approved (F4, #1887); its credit is only read, to tell what it owes. The release lands
PAYMENT_PENDING, where the clamp runs; a stay left with nothing to pay
is booked (`INV-CAP-044`, `INV-MOD-065`). Exception: one parked as an
unpaid approved request (`wasParkedAsUnpaidApprovedRequest`) is released to PENDING, keeping its beds
and payment deadline, if under the lodge lock its party still fits its own
nights, itself uncounted, or carries an overbooking stamp
(`requestBedsAtRelease`). Otherwise the beds are gone: it lands
PAYMENT_PENDING, and the reply and audit entry say so unless an admin capacity
hold keeps them (`INV-MOD-018`; owner decision, [recorded on #4480](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8147652151)).
Its ONE writer is the officer review route. Every edit
door refuses AWAITING_REVIEW; a linked guest's self-removal, or an invited
adult's yes (`INV-HOST-059`), reaches a parked booking but keeps its review open; a
request hold is refused as quote-priced.
A flagged PAID/CONFIRMED booking clears its review in place and keeps its
status. Pin: `awaiting-review-release-one-writer.test.ts`.
Parking a booking that holds no beds needs room
(`assertBedsForReviewPark`), an officer's DRAFT edit included. With none, a new
draft (`createDraftBooking`), or one sent to an officer (`INV-HOST-058`), stays DRAFT
and still expires, and someone leaving
(self-removal, decline, lapse) is never refused: the review opens PENDING, status
and hold stay. A guest add never parks (`resolveGuestAddReviewFields`).
Under review an unpaid booking takes no new payment, parked or not,
nor credit change (`openReviewBlocksNewPayment`; not unpaid CONFIRMED, #1100). A card
payment already taken settles the parked booking to PAID, beds kept, review left
for the officer. Once declined, the capture is refused and goes back when the
cancel commits (`settleableStatusesFor`). One an edit's new price superseded goes back too
(`INV-PAY-138`). Pin: `parked-review-edit.realdb.test.ts`.

## INV-MOD-065

A booking that owes nothing is booked where it stops waiting, in that transaction:
the $0 payment, PAID, its ledger lines. No pay door takes $0.

- **An officer approves its review** (ALP-1324): parked in AWAITING_REVIEW, or left
  PAYMENT_PENDING or on a hold with no non-member (`isHoldPaidNow`) because the
  review opened without parking it (ALP-1407).
- **An edit leaves it free**: a hold whose last non-member goes (ALP-1431), or one
  PAYMENT_PENDING (ALP-1442), by any edit but a guest add (`settleFreeHoldAfterEdit`).
  A child's night with no adult opens a review instead (`INV-HOST-058`).
- **No room** refuses an owner's or officer's edit, never someone leaving or
  accepting. Then a hold waits for the job, and a PAYMENT_PENDING booking is cancelled,
  owner and officers told; one invoiced or paid (`isInvoicedOrPaid`) opens a review.
- **The hold job** takes free holds still waiting, oldest first, and cancels one
  without room, unless it has an open review or checks in by today.
- **Owes nothing** is price and recorded change fee, less credit applied, read
  under the locks. Credit above the price goes back.
- **Beds.** The nights still to come must fit, the booking itself uncounted, or
  hold their beds or carry an overbooking stamp (`checkBedsForPayment`); otherwise an
  approval is refused. A finished stay needs none; only an edit or approval books one.
- **Whole.** No night comes off and nothing is repriced, except that a stay held from
  the waitlist is first cut to its nights left (`INV-CAP-044`).
- **Left out** of approvals and holds: a booking request's own booking; one invoiced,
  on internet banking or paid (an unfinished card payment is no bar, ALP-1406); a
  DRAFT; and, unless parked, a place its group's organiser pays for.

One settle step, `settleReleasedStay`. Pins: `free-hold-settle.realdb.test.ts`,
`unpaid-free-stay.realdb.test.ts`, `waitlist-review-approval.test.ts`,
`waitlist-nights-left.realdb.test.ts`, `children-need-an-adult.realdb.test.ts`.

## INV-MOD-014

Xero deallocation on Internet-Banking bookings (F3, #1887): the positive clamp
offset and `APPLIED_CREDIT_DEALLOCATION` outbox operation commit in the SAME
member-credit-locked transaction. The worker later obtains Xero's real
allocation IDs, checkpoints them, deletes the invoice allocations, recreates the
reduced integer-cent target, verifies it, then reduces the local allocation
slices. Before releasing the member lock it atomically snapshots the desired
signed-ledger cents and every precise slice into the same durable operation.
Inbound repair, a later clamp, and allocation planning inspect that RUNNING (or
provider-ambiguous FAILED/PARTIAL) fence while holding the same member lock, so
each mutation is wholly before the snapshot or deferred until convergence; no
stale target can release newly valid credit. Multiple notes and multiple local
lots per note are supported.

## INV-MOD-015

After verification, the same local transaction deactivates the superseded
synthetic/actual `APPLIED_CREDIT_ALLOCATION` row links (or the Payment-scoped
`APPLIED_CREDIT_REMAINDER_ALLOCATION` link for a minted remainder) and creates
active replacements keyed by the actual allocation IDs returned by Xero. A zero
target has no active allocation link. Durable checkpoint history records every
row's current/target cents, prior links, Xero-read IDs/amounts, and the provenance
rule used for an equal-total match, so a crash after provider recreate can heal
local link truth without another create.

## INV-MOD-016

Crash/retry contract: partial deletes resume only checkpointed IDs; a crash after
provider recreate but before the local update verifies the target and completes
the local reduction. Simultaneously claimed allocation/deallocation workers for
one Payment return their transient losers to PENDING; a subsequent scan executes
them without overlap instead of stranding both FAILED. A provider total that is
neither exact local state nor a checkpointed
partial/target is ambiguous (for example, a manual Xero edit): the operation
fails visibly for operator retry/manual review and never guesses an ID or amount.
One narrow exception is not a genuine failure: a post-delete+recreate re-GET (or
the next retry's top-of-loop guard) whose total is explained purely by Xero
eventual consistency relative to the durable BEFORE_DELETE/PROVIDER_VERIFIED
checkpoints — a just-deleted allocation still listed, or a just-created recreate
not yet listed (all visible IDs are checkpointed-or-the-recreate) — is
classified transient and requeued to PENDING with backoff (bounded; repeated
non-convergence still lands terminal FAILED for the operator). Only totals or ID
sets that no eventual-consistency projection explains stay terminal.
The admin retry action never invokes either multi-call applied-credit handler
inline: one atomic FAILED/PARTIAL-to-PENDING compare-and-set wins, then the
outbox's PENDING-to-RUNNING claim remains the sole provider-call authority.
Never-captured cancellation and Internet-Banking hold expiry derive the
invoice's allocated credit from the precise positive
`MemberCreditNoteAllocation.amountCents` aggregate, not the coarse historical
`MemberCredit.xeroCreditNoteId` stamp, which cannot represent a partial clamp.
Only those two paths take the member lock and fence: they defer the entire
transition while an `APPLIED_CREDIT_DEALLOCATION` is PENDING, RUNNING, FAILED,
PARTIAL, or WAITING_PAYMENT. This prevents either transition from freezing a
clearing-note amount against the pre-clamp slices; after the worker reaches
COMPLETE, the retry reads the converged target slices. The paid/captured cancel
(refund) path does not take this fence: it restores credit from the payment
mirror (a mirror-based, capped restore) and never sizes any clearing amount
from slices, so no slice-derived money error is constructible there.

## INV-MOD-017

Inbound/legacy repairs that stamped `BOOKING_APPLIED.xeroCreditNoteId` without
creating a precise slice are upgraded under the same transaction lock before
clamp, cancel, expiry, or deallocation reads them. Repair requires exactly one
positive funding lot and enough unallocated cents, creates the
`MemberCreditNoteAllocation` plus active provenance link, and fails closed on
missing or ambiguous provenance. Allocation rows are mutable working slices:
provider-verified deallocation may reduce or delete them. Immutable-equivalent
audit is retained in the deallocation operation's request checkpoint/history
(prior and target cents, provider IDs and match rule) and the inactive/active
`XeroObjectLink` history. Repair validates an existing slice against the signed
ledger rather than accepting it merely because it exists; net-zero historical
negative plus positive-clamp rows never recreate a fully deallocated slice.
When a later unstamped application makes the booking net-negative again, any
active or inactive allocation-link history for the old note/invoice remains a
tombstone and still blocks reconstruction; only provider-observed inbound repair
may recreate working state.
Inbound provider-observed increases/decreases reconcile the precise slice and
append a signed offset instead of rewriting the historical negative application;
superseded allocation links are deactivated, not erased.
Because Xero omits zero allocations from credit-note responses, inbound repair
also diffs active applied-credit allocation links and treats a previously linked
invoice that is now absent as a provider-observed zero target.
Inbound applied-credit reconciliation resolves its payment/member context first
from `CANCELLATION_REFUND` `MemberCredit` rows stamped with the note; when a note
has no such provenance — e.g. an admin-adjustment-minted remainder note — it
falls back to unambiguous LOCAL provenance instead (#1925): the precise
`MemberCreditNoteAllocation` slices stamped with the note joined to their funding
lots, cross-checked against the note's ACTIVE allocation links. That fallback
fails closed (no write, identical to the pre-#1925 skip) whenever the member is
not uniquely identifiable, a slice is missing its funding lot or booking, an
active link references a slice/payment outside the stamped set, or no active link
proves the allocation existed; tombstoned links reopen no live booking. Every
repaired amount is still derived downstream from the provider targets and precise
slices, so the fallback introduces no amount guess of its own.
Applied-credit provider allocation child operations retain their parent booking,
payment, and operation context. They are never manually replayed inline; retry is
performed only through the serialized parent/outbox workflow so a stale child
cannot recreate credit after deallocation.
Legacy contextless children are also fail-closed by their precise-slice or direct
Payment allocation shape; explicit queued credit-note allocation repairs remain
separate and retryable.

## INV-MOD-018

Every modification path also applies the same lifecycle transitions: a
PAYMENT_PENDING booking whose EFFECTIVE (credit-reduced) price drops to zero
auto-pays with a zero-dollar payment (superseding and cancelling any outstanding
primary PaymentIntents so a stale checkout tab cannot capture the pre-change
amount), any *other* price
change supersedes pending primary intents stranded at the old amount (#1161 —
and belt-and-braces, both intent-issuing endpoints refuse to hand out a
client_secret whose amount no longer matches `finalPriceCents`, and the
Stripe webhook alerts admins before refusing a capture that mismatches the
booking's current total), and the non-member
hold is recalculated from the remaining guests (all-member bookings clear the
hold; bookings inside the hold window or under a disabled hold policy move
PENDING → PAYMENT_PENDING). Two exceptions. A booking the edit parks stays
AWAITING_REVIEW, whatever the hold setting (`INV-MOD-013`). An unpaid approved request booking
(`isUnpaidApprovedRequestBooking`) keeps PENDING and its payment deadline,
because PAYMENT_PENDING holds no beds (`INV-CAP-004`); a bed goes only with the
guest or night an edit removes (owner decision 28 Dec 2026,
[recorded on #4480](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8147652151)).
The same change must produce the same booking state regardless of which endpoint made
it. That includes who is asked for an increase: every door (batch edit, date
change, guest add, guest removal) asks `canAskCardForIncrease`, so a booking
paid wholly with credit (a $0 captured payment) is asked by card for the extra,
whether or not Xero is connected (#3502, owner decision 6 Oct 2026).

## INV-MOD-019

Self-service edits obey a date-window edit policy (`getBookingEditPolicy`):
future bookings edit freely, an in-progress stay (checked in, not yet checked
out) may only extend its **future** nights with the check-in locked, and a
fully-past stay is not self-editable at all. (The booking stays editable
through its whole check-out day — an edit-window rule, not a presence rule;
the stay-boundary invariant in "Booking Dates And Capacity" is unaffected.)
On an in-progress extension the
minimum-stay policy is evaluated over the **whole contiguous stay**, not the
added nights alone (#2124): because the original check-in is kept fixed, the
modify-quote preview runs `validateMinimumStay` across `[checkIn, newCheckOut]`
(the already-valid original plus the added nights), so a member can extend
their check-out one night at a time even across a weekend minimum-stay rule —
the added night alone would fail the minimum, but the whole stay satisfies it.
A genuinely too-short whole stay is still reported. (The create path evaluates
each new booking's own range, so a separate contiguous one-night booking is
still subject to the minimum — deferred as scope B on #2124.)

**Officer-approved exception (#3750).** Approving a `LOCKED_PERIOD` change request
on a finished stay (fully past, or `COMPLETED`) applies every part of it through
`modifyBookingBatch`'s `finishedStayCorrection` mode — reachable only from that
approval's executor, never from a request body. Add-only carries no change fee;
whatever else the correction removes — guests, or nights trimmed off kept
guests, valued net of promotion — is charged the same-day (0-day) tier's
retention as its change fee, paid or unpaid (on an unpaid stay it is added to
what is owed, `INV-PAY-119`), never netted against what is added; nights it
adds are charged normally, and the ordinary late-change fee does not apply.
Member self-service on a finished stay stays refused. Officer-entered guests
and promo codes (`INV-REQ-011`, `INV-REQ-013`) are applied the same way.

## INV-MOD-063

**Officer work-party correction on a started stay (fork triyder/AlpineClubBookingsNZ#127, fork triyder/AlpineClubBookingsNZ#130; owner
decisions 1 and 2 of 18 Nov 2026, maintainers' comments on #5149:
https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5149#issuecomment-6951626920
and https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5149#issuecomment-6952444211).** An officer's "Add to work party" or "Remove from work party"
on a stay in its in-progress window is the one promo change an in-progress
stay admits. `modifyBookingBatch`'s `officerWorkPartyCorrection` service
argument, which no request body can carry, asks `getBookingEditPolicy` for
its "work-party-correction" mode: admin only, an active-lifecycle status,
never a finished stay, and no date change (refused). The edit is then priced
as a whole stay, not by the in-progress plan: every held night keeps its
`INV-MOD-028` value, so no night is re-rated and history is not repriced,
and the promotion re-runs over every night. The work party's discount
therefore reaches every night inside its window, including nights already
slept, and no night outside it. The booking's other codes are re-priced as on
any edit (`INV-MONEY-039`) but judged on the earlier of today and the
check-in day, so a code that lapsed during the stay is kept, never billed back.
A correction moves no guest or night, so on a booking whose status already
holds its beds the pricing pass skips the bed check (through
`skippedBedCheck`, which gates only capacity; a census pins that) and an
officer's overbooking approval stands (`INV-LOCKOUT-042`). A booking holding
none yet takes the check, as a $0 settle makes it PAID. The money is triyder/AlpineClubBookingsNZ#129's: no change fee, an Add's
reduction returned in full and untiered, a Remove's increase owed on the
booking, with credit already given and refunds already paid left alone. Every
other in-progress edit still refuses a promo change (`INV-MOD-019`).

## INV-MOD-025

**Amended by INV-MOD-028 (#3031, epic #2797; #4317).** Two of #2744's clauses
are gone: the refund ceiling and the even-split write-back. Every edit path
values a held night by `valueStrandNights`, whose figures add up to the guest's
stored total, and none values one at current rates. Whether an edit's new
nights are discounted is answered by INV-MOD-006 and INV-MOD-026 and nowhere
else. Not retired: the body still holds enforced rules, and retirement is an
open question on #2770.

**Price the nights held, never the envelope (#2736).** An in-progress edit
prices, quotes and persists each guest over the nights they hold — the canonical
`BookingGuestNight` set — never over the `stayStart`/`stayEnd` envelope.
`buildInProgressGuestRangePlan` carries the night set, reached through
`getExplicitGuestBedNightKeys` with `expandStayEnvelopeToNightKeys` as the
fallback for a guest with no night rows, so the expander's half-open contract
(INV-DATE-020) and the bed-allocation planner's one-pseudo-guest-per-night feed
are untouched. An existing guest's proposed nights are the held nights that
survive the new check-out plus the new nights an extension buys, contiguous from
the morning after their last held night (read off the night set, not `stayEnd`)
and never before the booking's old check-out. Everything downstream reads that
list:

- the future window is priced night by night through `calculateBookingPrice`'s
  explicit-nights branch, so seasonal, age-tier and rate-membership-type
  differences apply per night;
- `composeProposedNightPrices` computes the per-night amounts over the list, so
  the rows written back cover only nights the guest holds;
- capacity ranges carry their nights, so no bed is claimed on a night the guest
  is not there, and `capacityRangeStart` is the earliest night any range
  occupies, not the pricing anchor, so an over-capacity night (#1668 override)
  or whole-lodge hold (ADR-001 decision 5) that the edit puts nobody on cannot
  refuse it;
- a guest is active for the future when they hold a future night.

For a contiguous stay that runs to the booking's check-out, whose night rows are
exactly priced at a rate that has not moved since, every output equals the
pre-#2736 envelope arithmetic, to the cent, the night and the thrown error,
proven by re-implementing that arithmetic in
`booking-edit-guest-ranges-sparse.test.ts`.

**An edit sells only the nights it creates (#2743).** A night is added to an
existing guest only when the edit moves the check-out, and only within
`[bookingCheckOut, newCheckOut)`: the added leg is bounded below by
`bookingCheckOut` and by the morning after the guest's last held night. An edit
that leaves the check-out alone — a guest added or removed, a promo or
member-link change — adds no night to anybody. A name-only edit never builds
this plan: it is identity-only on both routes (`buildIdentityOnlyPricing` on
apply, a `priceDiffCents: 0` early return on quote).

The discriminator is whether a guest's held nights reach the booking's
check-out, not whether they have gone home:

- **Runs to the check-out** (last held night is the night before
  `bookingCheckOut`): `heldEndExclusive` already equals `bookingCheckOut`, so
  the bound is a no-op, extension included.
- **Leaving today** (stay end is the check-out, one day behind the window;
  #2029): the new night is bought at the same price from the same anchor. Also a
  no-op.
- **Stops short of the check-out**, whether departed or still in the lodge: the
  nights between their last one and the check-out are not sold to them, so an
  extension gives them the new nights after a gap. Money only moves down, but
  for a present guest too, and the bed board shows them out and back.

Extending the check-out still admits every remaining guest, a departed one
included, for the nights past the old check-out, written as a second run after a
gap. The plan overrides `BatchModifyInput.guestStayRanges` for every existing
guest as for an added one, and the edit panel offers no per-guest end on an
in-progress edit (`gridMode` and `rangeMode` are off when `isInProgressEdit`).
An API caller's `guestStayRanges` for an existing guest is ignored, not refused:
a range inside the check-out is a no-op, and one past it takes effect only
through envelope expansion. #2743 accepted this; changing it is a new feature.

An edit may leave `Booking.checkOut` claiming nights no remaining guest holds
(remove the only whole-run guest). The save is accepted, and the containment
triggers (`BookingGuest_stay_range_within_booking`,
`Booking_dates_consistent_with_guests`) permit it: they test containment, never
coverage.

**Refusal.** When no remaining guest holds a night from the edit window on —
including a booking whose check-out is ahead but every guest's stay has finished
— the save is rejected. It fires only when nobody is left in the future window,
never when the tail is partly uncovered, and is unreachable for a contiguous
stay that runs to the booking's check-out. It names the check-out that would
work: the morning after the last night anybody holds, clamped at
`editableFrom`, because an earlier one is refused by the function's first guard
and by `resolveTargetDates`. Removing every guest yields the original sentence.
Both routes replace it (#1888), with "Unable to price the requested future-night
changes" (preview) or "No season rate found for the requested dates" (save);
showing the date is UI work.

**Disclosure.** The quote emits one aggregate line for all existing guests —
`"Future-night date change"` or `"Future-night guest range change"`, carrying
`futureExistingDeltaCents` summed across the party — with no per-guest or
per-night breakdown, and the in-progress panel has no per-guest night grid. A
retained re-admission's charge is accepted without per-guest disclosure;
itemizing it is a quote-route change.

**Frozen exception proposals.** A policy-exception approval
(`booking-exception-approval.ts`) executes `modifyBookingBatch` from a stored
delta against a party from `buildModificationProposalParties`, which resets
every remaining guest to the new envelope; on an in-progress booking execution
gives each guest their own nights plus `[oldCheckOut, newCheckOut)`, so the
reviewed proposal over-states nights and price. The executed party is
authoritative; it claims fewer beds and charges less.
`booking-exception-frozen-party-matches-planner.test.ts` does not cover this: it
compares against `prepareGuestPlan`, not `buildInProgressGuestRangePlan`, with
fixtures outside the frozen clock's in-progress window.

**A night is worth what it was sold for, both ways (#2744).** The guest's stored
`BookingGuestNight.priceCents` is passed as `lockedNightPrices` to the old-price
and new-price windows alike: a night given back is credited at what the member
paid, never the current season rate, and a kept night carries one price on both
sides and cancels, so an extension's delta is exactly the nights it adds and no
bought night is re-rated. Locks win over the discount, so a removal never strips
a group discount the member bought (INV-MOD-005, INV-MOD-006). No edit leaves a
guest owing less than nothing: a negative stored `priceCents` is not a sold price
and is treated as no recoverable price, so giving a night back never charges the
member. A night with no recoverable stored price is credited at its
`valueStrandNights` value, neither at today's rate nor clamped (INV-MOD-028).

**The group discount applies to what the edit buys, counted per night
(#2756).** The plan prices the whole party in one pass per window, as the
guest-add route does; each guest's amounts are their slice of the combined
breakdown.

- The **post-edit** pass, over the nights each guest ends up holding, prices
  everything the edit buys: an added guest's window and an extension's new
  nights. A removed guest's proposed nights stop at the edit window, a shortened
  check-out drops its tail, and a partial-stay guest counts only on nights they
  hold, so an absent night cannot make up the minimum.
- The **pre-edit** pass, over the nights each guest holds inside the edit
  window, values nights the edit takes away and is passed no discount config, so
  it is byte-identical to before #2756. INV-MOD-006's "never loses a discount it
  bought" on removal is achieved by the lock, which counts no party.
- A night a guest **keeps** is valued from the post-edit pass in both windows, so
  it cancels and nothing already bought moves — a legacy guest with no
  recoverable price included — and crossing the minimum re-rates no slept night
  (INV-MOD-005). The pass is bounded below by the earliest night the edit prices,
  reaching below the edit window only for the #2029 check-out-day night.
- A night below a guest's own first priced night is in that pass for the party
  count only, and carried only when its price is locked, which needs no rate
  lookup; an unlocked one is dropped, which can withhold a discount but never
  invent one. The apply path maps a plan failure to the quote route's 400, so
  preview and apply agree.

At a club that has not switched the discount on, an edit does not move by a cent.

**Written-back amounts are each night's real value, not an average (#2744).** A
kept night keeps its `valueStrandNights` value (its stored price on an exactly
priced strand) and a newly bought night takes its own season rate; that list is
what `BookingGuestNight.priceCents` receives. The amounts, plus any money
INV-MOD-028 leaves unattached (a negative stored total, D11), sum to the guest's
total exactly in integer cents, so Xero's invoice lines multiply back out
(INV-MONEY-001, INV-MONEY-003). A guest left holding no nights — removed before
their stay began — is valued under INV-MOD-028.

**Money direction.** For exactly priced rows, against the pre-#2743 answer
nothing moves up (other row shapes are valued under INV-MOD-028): every
difference is a member paying less or a refused edit. Against the pre-#2736
arithmetic, on drifted data (a stored `stayEnd` claiming more nights than the
rows), an envelope drifted to or before the check-out lands back on the
pre-#2736 answer, and one drifted past it loses the phantom refund for nights
never bought (delta zero), each pinned by its own case in
`booking-edit-guest-ranges-sparse.test.ts`. A refund on a stay whose season rate
has changed is what the club charged. `in-progress-edit-sold-price-census.test.ts`
stops a loader selecting night rows without their price.

A guest **added** during an in-progress edit is admitted for
`[editableFrom, newCheckOut)`, overriding any per-guest range or night set the
request carried, materialised as a night list so every consumer reads one shape.

**History is not repriced.** A booking already edited under the envelope
arithmetic, a today's-rate refund, averaged per-night rows or without the
edit-time discount keeps its rows and price, and a guest already below zero is
left as found, neither driven deeper nor repaired. These rules bind edits from
here on; any correction is an owner decision and a separate, audited adjustment
(#2745, #2756; read-only audit `bookings:audit-mid-stay-edits`, #5242).

History: #2736, #2743, #2744, #2756, #2770, #4317.

## INV-MOD-020

Minimum-stay is also the first consumer of the booking-policy exception
foundation (#2363). The only soft-policy reason codes are `MINIMUM_STAY` and the
reserved `ADULT_MEMBER_HOSTING_REQUIRED`; every other failure remains a hard
stop and cannot enter `aggregatePolicyExceptionViolations`. A minimum-stay
violation freezes its policy id/version, resolved club-wide or lodge-specific
scope, exact affected NZ lodge nights, minimum/actual-night requirements,
eligibility, message, and `HOLD`/`NO_HOLD` capacity mode. Multiple eligible
violations sort deterministically and aggregate to `HOLD` if any row says
`HOLD`.

## INV-MOD-021

That snapshot is transport data only in #2363: it explains a refusal, it never
authorises one. **Every** member-facing mutation path stops server-side for a
non-admin actor, and the list is exact:

- booking create (`POST /api/bookings`) — HTTP 400;
- member group join (`POST /api/group-bookings/[code]/join`) — HTTP 400 with
  code `MINIMUM_STAY_VIOLATION`;
- public non-member group join, at **both** stages — staging
  (`POST /api/group-bookings/[code]/join-request`) refuses with HTTP 400 before
  a verification token, join row, or email exists, and verification
  (`POST /api/group-bookings/join/verify/[token]`) re-reads the CURRENT policy
  set and fails closed with HTTP 409 `minimum_stay` before any member, booking,
  payment or pay link is created — an emailed link lives 48 hours, so a rule
  tightened inside that window must not be honoured. Both stages are
  unauthenticated, so both answer with the SAME generic sentence
  (`PUBLIC_GROUP_JOIN_MINIMUM_STAY_MESSAGE`) and carry nothing else: staging
  throws a `GroupBookingError` with a message and `MINIMUM_STAY_VIOLATION` only,
  verification returns `{ outcome, message }` only. The rule-naming sentence and
  the frozen snapshot exist solely in a `logger.warn` line each stage writes
  beside its refusal — not merely unread by the route, but absent from what the
  route holds, because both surfaces are one field-spread from the wire;
- member date modification through the live edit surface
  (`PUT /api/bookings/[id]/modify` → `modifyBookingBatch`) — HTTP 400, checked
  before the guest plan, pricing and capacity. Its sibling
  `PUT /api/bookings/[id]/modify-dates` (`modifyBookingDates`) carries the same
  block. On the batch path the check runs **only when the edit actually moves a
  night** — the resolved envelope after any `guestStayRanges` widening differs
  from the stored one (`resolveTargetDates().datesChanged`). An edit that leaves
  every night where it was (a guest add, a guest removal, a name fix, a credit
  election) cannot admit a NEW violation, so enforcing it could only hard-block
  an unrelated fix to a booking already grandfathered outside the policy, with
  no remedy the member can reach. `modify-quote` gates its own advisory check on
  the identical predicate (`targetDatesChanged`, computed the same way), so
  preview and apply agree on every request shape.
- waitlist-offer confirmation (`POST /api/bookings/[id]/waitlist-confirm` →
  `confirmWaitlistOffer`), on **both** offer kinds. Confirming turns a queue
  placeholder into capacity-holding status, so it is a fresh commitment to those
  nights, and an offer lives 48 hours — long enough for a rule to be tightened
  under it. A same-lodge offer is evaluated against the booking's own lodge; a
  cross-lodge offer (ADR-004) is evaluated against the **offered** lodge, which
  matters because per-lodge policy resolution replaces rather than merges, so
  that lodge can carry rules the member's own lodge never had, and because the
  cross-lodge path calls `createConfirmedBooking` directly and would otherwise
  apply no rule at all. Both checks run outside any transaction and fail closed
  **without consuming the offer**: the entry reverts to `WAITLISTED` under the
  relevant lodge's capacity lock, exactly as the capacity-lost and
  no-longer-eligible branches do, and the member gets a plain sentence with code
  `MINIMUM_STAY_VIOLATION` while the frozen snapshot stays in the server log.
  There is no admin branch on this path by construction: the confirm refuses any
  actor other than the booking's own member with `Forbidden`, so the only actor
  that ever reaches the check is a non-admin confirming their own offer.
  Because the same-lodge check reads the offer OUTSIDE the claiming transaction
  and runs only when that read already saw a live same-lodge offer this member
  owns, the claim carries a backstop: it records whether the check actually ran,
  and if it finds `WAITLIST_OFFERED` under the lodge lock either without that
  evidence or with a `waitlistOfferedLodgeId` the pre-read did not see, it
  refuses with code `CONFIRM_RETRY` (HTTP 409) and writes nothing at all. The
  offer sweep (`processWaitlistForDates`) makes exactly the
  `WAITLISTED -> WAITLIST_OFFERED` transition that invalidates the pre-read and
  the route carries no rate limit, so without the backstop an offer created in
  that window would be claimed with the policy never evaluated. Refusing is
  retry-safe by construction — no status moves, no allocation is touched and the
  offer is not consumed — so the next attempt re-reads the row and the guard
  evaluates for real.

## INV-MOD-022

The admin exemption is **not one predicate**, and the difference is deliberate.
State it per path:

- **Booking create** exempts an authorised **on-behalf** booking only
  (`isAuthorizedOnBehalf`). A dual-hat admin booking for THEMSELVES is still
  checked — #1442's decision: acting as a member means being held to the members'
  rules. Role alone buys nothing here.
- **Both modify paths and the modify-quote preview** exempt any ADMIN actor
  (`actor.role !== "ADMIN"` / `!isAdmin`), including admin-on-behalf edits.
- **Member group join** exempts any ADMIN session (`sessionRole !== "ADMIN"`),
  self-join included — the create path's narrower rule is not mirrored here.
- **The two public non-member group-join stages and both waitlist-offer confirm
  paths have no admin branch at all**, because no admin actor can reach them:
  the public stages are unauthenticated non-member surfaces, and a confirm
  refuses any actor other than the booking's own member with `Forbidden`.

## INV-MOD-023

Advisory surfaces — modify quote, policy check,
and the edit panel's banner — report the same facts without gating anything;
the panel deliberately leaves Save enabled because the server is authoritative.
No request row is persisted, no capacity is reserved from `HOLD`, and evaluation
never bypasses capacity, subscription, membership, linked-member-night,
authentication, payment, privacy, date, or data-integrity gates. #2365 owns
durable request state, approval/revalidation, capacity reservation, and the
mixed soft/hard admission order. Every caller evaluates against the resolved
booking lodge; unknown or inactive explicit lodge ids are refused rather than
falling back.

## INV-MOD-024

Minimum-stay policy administration is versioned. Every create supplies
`capacityMode`; every update/toggle/delete carries the loaded `version` and a
stale version is refused instead of overwriting a concurrent admin or import.
Config transfer is the one replace-set exception: it takes the config-import
lock then the shared policy-set lock, re-plans, and may delete omitted policies
only after they appeared in Preview. Existing policies migrate to `HOLD`.

## INV-MOD-028

**Every night a guest holds has a value, read from stored data and adding up to
the guest's stored total** (#4305, epic #4302, owner decision D1, 23 Oct 2026).
This replaces epic #2797's "exact evidence or review, never an estimate" as the
valuation rule. Its one home is `valueStrandNights`
(`src/lib/strand-night-valuation.ts`).

A night's row is usable when its `BookingGuestNight.priceCents` is a
non-negative integer. A missing, `NULL`, negative or non-integer row leaves the
night unvalued. A stored `0` is a real price (a comped night). Provenance never
changes a value.

- **R1.** Every night has a usable row and the rows sum to
  `BookingGuest.priceCents`: the rows are the values. Such a strand is **exactly
  priced**.
- **R2.** Otherwise, if some nights are unvalued and the usable rows sum to no
  more than the total, those rows keep their figures and the remainder is split
  evenly over the unvalued nights.
- **R3.** Otherwise the total is split evenly over every night.
- **A negative stored total** values every night at $0 (D11). The database
  forbids one, so every edit door refuses it, logged for #2745.

An even split puts leftover cents one each on the earliest nights
(`evenlySplitCents`).

**Every edit prices with it, and none parks** (#4317). Each door locks every
held night at its value (`src/lib/edit-night-valuation.ts`): a kept night keeps
it, a returned one is credited at it, a bought one is priced at current rates,
and a removed guest is credited its stored total. The headline moves only by
that change (`editedBookingTotalCents`), so a gap a parked edit froze stays until
`bookings:edit-review-cleanup` re-bases it (#4343); carrying it below zero refuses the edit. A promotion re-decided over a split strand's nights can move a
guest the edit did not touch. Quote equals save.

## INV-MOD-036

**Legacy: settles tasks raised before #4317; wave C removes it.** Since #4317 an
edit re-writes a `NULL` night at its `INV-MOD-028` value. Settling an older review
may record each unpriced night's sold price, typed by a PERSON (#3191, epic
#2797; owner decision 31 Aug 2026), only under these four conditions:

- **the officer types every figure.** A partial answer is refused rather than
  completed, and there is no derivation anywhere in that path - no even split, no
  rate lookup, no rounding, no defaulted zero.

- **the figures reconcile.** Together with already-priced nights they must
  sum to `BookingGuest.priceCents` adjusted by the settlement: minus a refund,
  plus a charge. Re-base the strand's stored total to that sum in the same write
  so the strand is exactly priced;

- **this repair never rewrites an existing price.** Every night write is fenced
  on `priceCents: null`; stored `0` is protected. The strand total is fenced on
  its previous value; a race refuses the repair. It is the one writer that
  fills a NULL with a typed figure; since #4317 an edit also replaces one with
  its `INV-MOD-028` value.
  #3794 also permits `school-pending-adult-resolution.ts` to reconcile accepted
  quote terms while naming pending SCHOOL adults: proved, already-priced
  held-night IDs only, NULL refusal, and exact affected-count rollback;

- **it is audited as a money-affecting act**, in its own entry
  (`booking-payment.stored-night-price.record`, category `payment`) rather than
  as metadata on the settlement beside it - it can also happen on a DISMISSAL,
  whose entry says in as many words that nothing moved.
 #3498
  moved its four per-strand figures into a `repairedStrands` array, one object
  per strand - breaking, still `null` not empty, older rows left flat.

## INV-MOD-037

**Legacy: settles tasks raised before #4317.** It is OPTIONAL, and that is a
decision rather than an omission. A settled amount
is not always a restatement of what the nights were worth - a change fee, or a
hand-back reduced by policy, will not reconcile - so requiring it would let a
repair that is optional by nature hold a money question open. What is NOT
optional is the asking: the settle screen lists the blanks.

**Four things this deliberately does not repair.** A strand with a negative or
fractional stored row is not offered the boxes at all: those rows are an absence
of usable evidence too, but they are not `NULL`, so filling the blanks beside
them would leave the strand still unable to reconcile - a promise of a repair
that is not one. Rewriting them is #2745's audited decision. Nor does anything
here create a missing night ROW, which is a different act from filling one in.
A `STORED_TOTAL_MISMATCH` strand - every night priced, and those prices not
summing to `BookingGuest.priceCents` - gets no boxes either, and for a different
reason from the other two: it has no blanks, so the summary is `null` and the
screen stays silent. It parked on every edit until #4317, which values it by
splitting its stored total evenly (`INV-MOD-028` R3).

## INV-MOD-038

**Legacy: settles tasks raised before #4317.** **What the re-based
`BookingGuest.priceCents` is read by, since the booking's headline totals alone
would leave that unsaid.** The strand total
this repair moves is a Xero input, and the repair also flips a strand out of the
whole-stay fallback into per-night runs (`buildInvoiceLineItems` sends a guest
holding any unknown night down the legacy branch, #3170). Three consumers, and
none of them restates an amount already billed:

- **the primary booking invoice** is a date-and-narration update and nothing
  else. `updateXeroBookingInvoiceForBooking` copies `quantity`, `unitAmount` and
  `lineAmount` from the invoice as Xero currently holds it and takes only the
  DESCRIPTION from the rebuilt line items, so no re-pricing of that document is
  reachable from here at all - not from the settle itself, which classifies as
  `datesChanged: false, guestIdentityChanged: false` and queues no update, and
  not from a later date-change edit, which queues one that moves no money. Pinned
  by `xero-booking-invoice.test.ts` -> "updates primary invoice dates and guest
  line narration without changing amounts";
- **a group settlement invoice** does build its amounts from `priceCents`, but it
  is raised ONCE from current state and re-asserts its existing link on every
  later attempt. A repair therefore lands either before it is raised, where it
  bills the corrected figure, or after, where it changes nothing;
- **the finance revenue reconciliation** counts a `NULL` night as excluded rather
  than as zero, so an unpriced strand shows as a positive variance against Xero
  and the OPEN review is the system's record of why. Recording the prices closes
  that variance, which is the report working as intended rather than a number
  moving under it.

## INV-MOD-039

**Superseded for edits by `INV-MOD-028` (#4317).** An edit no longer tests a
strand's evidence, and never answers with a typed cause in place of a figure: it
keeps or credits every held night at its value and prices every night it newly
buys under current pricing policy (INV-MOD-005, INV-MOD-006). Provenance never
changes a value, so an `EVEN_SPLIT` or `UNKNOWN` row is valued like any other
usable row.

The operation-grain test (#3275, #3277) no longer decides any write: since
#4317 review H1 the legacy review re-base values nights the same way
(`INV-MOD-056`). It survives in the night-price provenance census, where
`EVEN_SPLIT` and `UNKNOWN` still read as inexact.

## INV-MOD-040

**An edit writes amounts again** (#4317). A parked edit used to write only which
nights each guest held, with a `NULL` on every night it could not value, and left
every stored figure as it was (#3170). Now each priced strand's rows are
re-written at their `INV-MOD-028` values and the booking's totals move with the
edit. A `NULL` already stored is read as an unvalued night and valued with the
rest of its strand, never as an amount.

Still prohibited as a source of a held night's amount: today's season rate for a
night the edit does not buy; a proportional estimator; any split other than
`valueStrandNights`'s (owner decision D1); and a clamp of a credit against a
derived total. The captured-cash settlement caps in `booking-modify-settlement.ts`
are NOT in this class and are untouched — they cap a refund against money
actually taken.

## INV-MOD-041

### Where it holds, and the retired fence

**It holds on EVERY edit door, and none of them parks** (#4317). The doors in
`INV-MOD-044` price every edit from stored data; a door added later prices the
same way, or this heading changes. A booking with no stored night rows no
longer parks: its nights are valued from the stay envelope and its stored total.
One parked before #4317 prices the same way. `bookings:edit-review-cleanup`
closes any still-OPEN review and re-bases a frozen headline once (#4343); until
that run, `editedBookingTotalCents` carries the gap. No path raises or reopens
a review.

**The pending-review fence is retired** (#4344 wave C2). It refused a
money-affecting edit while an `EDIT_FINANCIAL_REVIEW` task on the booking was
OPEN, and no edit is refused on that ground now. That rests on none being
OPEN: #4343's clean-up settles them, and the owner confirms the census reads
zero before this release serves (its deploy step). A consent removal made while
one was open already credited the guest, so the cleanup dismisses that review
and moves no more money.

## INV-MOD-042

**No door parks, so none freezes the money** (#4317). Every edit re-prices,
recalculates the promotion (bar a stay under way, `INV-MOD-043`), computes the
settlement options, moves the booking's stored totals and each strand's
`BookingGuest.priceCents`, and records the rate-type snapshot, as a priced edit
always did. The capacity check is unchanged. No `EDIT_FINANCIAL_REVIEW` task is
raised and no `NULL` is written.

**The late-notice change fee applies once the booking is paid** (owner decision
D8, narrowed 10 Nov 2026). Paid means a paid-like status (`PAID` or
`COMPLETED`), including a booking paid entirely with credit or a promotion, or
a payment already captured. An edit of a booking that has not been paid still
reprices, and records no late-notice fee on the quote, the history, the
payment, the amount owed, the invoice, or either ledger. #4661 and #4735, which
added that fee to an unpaid booking, are withdrawn for every new edit. A fee
already stored that way is left as it is. A paid edit's fee is recorded on the
payment once, by `applyPaymentAdjustments`, whatever was captured (#5039),
and is asked for: by card, on a supplementary invoice (`INV-PAY-170`), or, on
an Internet Banking booking with no primary invoice linked, on that invoice,
which the edit raises (#5288, `INV-PAY-163`). A finished stay's removal retention is not
this fee (`INV-PAY-119`). Pinned by `unpaid-edit-change-fee-owed.realdb.test.ts`
and `ib-unlinked-fee-ask.realdb.test.ts`.

**A promotion change asked for in the same request is applied.** A parked edit
used to drop a `promoCode`, `promoCodes` or `removePromoCode` and say so in one
sentence (#3179), composed in `src/lib/promo-change-not-applied.ts` (`INV-SSOT`)
and carried by the preview, the save response, the "Booking Modified" email, the
booking's history and the audit row. With no parked edit that sentence has one
cause left, `STAY_IN_PROGRESS`, which `INV-MOD-043` explains.

## INV-MOD-043

A stay already **under way** produces that sentence too, and today it always
comes out empty. Both surfaces refuse a promo change on an in-progress stay
outright — `resolveTargetDates` on the save, and the `isInProgressEdit` block in
the modify-quote route, with "Promo code changes are not available for
in-progress bookings" — so there is never anything to report. They build the
notice on that branch regardless, because wording nothing calls for warns nobody:
**relaxing either refusal cannot re-open the silence**, which is the whole reason
the in-progress arm exists.

That wiring reads a flag the promotion helper itself sets
(`PromoChangeResult.promoEngineRan`) rather than the caller's pricing branch,
because THERE ARE TWO STUBS. The batch service stubs the promotion figures for a
price-preserving echo (and, before #4317, a parked edit); `applyPromoCodeChanges`
stubs them again, internally, for any in-progress plan. An in-progress edit takes
no caller stub, calls the helper, and receives its stub — so a predicate written
at the call site would have left that one silent.

## INV-MOD-044

**The five edit doors, each priced from stored data** (#4317), and what is
peculiar to each:

- the IN-PROGRESS planner, `buildInProgressGuestRangePlan`
  (`src/lib/booking-edit-guest-ranges.ts`), behind both the modify-quote preview
  and the modify save (#3031). Its windows come from the guest's held night rows,
  not the stored stay envelope (`INV-DATE-020`), and its result is priced-only.
  It carries the stored promotion, never re-validated, capped at the new total;
  the save scales the stored redemptions to the cap in proportion
  (`capCarriedPromotionRecords`), then the night rows left on the stay
  (`INV-MONEY-029`'s one exception);
- the single-guest removal, `removeBookingGuestInTransaction`
  (`src/lib/booking-guest-removal-service.ts`), from the guest DELETE route
  (#3032). It credits the guest's stored `priceCents` and keeps every remaining
  guest's nights at their values;
- **the ordinary PRE-CHECK-IN edit**, `calculateModifiedPricing`
  (`src/lib/booking-modify-plan.ts`) (#3166). An other-club rate election is
  honoured like any other deliberate reprice. The preview runs the same plan over
  the same night sets, so it quotes exactly what the save moves;
- **the date change**, `modifyBookingDates`
  (`src/lib/booking-date-modification-service.ts`) (#3166);
- **the guest-add route**, `POST /api/bookings/[id]/guests` (#3166). The guests it
  adds are priced at current rates; existing guests keep their values.

A guest's acceptance re-price (#3827) values every strand the same way and no
longer skips a booking whose strands it could not read.

## INV-MOD-045

**Retired: #4344 (wave C1) removed both acts' screens and routes, so no person can supply these amounts any more; the completion door's half goes with wave C3 (D6).**
Until #4317 a blank was never repaired by a reprice, only by a person supplying
the amount; an edit now re-writes it at its `INV-MOD-028` value.

**There are TWO acts in which a person may supply those amounts, and both are
the same arithmetic** — one function, `checkStoredNightPriceRepair`, applied
with different arguments (`INV-SSOT`). Neither derives anything:

1. **Settling the review** (#3191). The officer types every one of a strand's
   BLANK nights, and they must come to the strand's stored total adjusted by the
   amount being settled. The settlement is what moves what the stay is worth.
2. **Recording what a non-reconciling strand's nights sold for** (#3214), on a
   booking with **no open review**, from `Admin tools` on the booking's own
   page. The officer types **every night the strand holds** — not only its
   blanks — and they must come to `BookingGuest.priceCents` **as stored**.

The second exists because the first could not be reached on the population that
needs it most. A booking converted from a public request is quote-priced, so
`QUOTE_PRICED_EDIT_BLOCK_MESSAGE` refused every edit that could park it, and no
park meant no review to settle; #3214's own refusal closed the last door. It also
covers the two unusable shapes the settle-time repair structurally cannot — a
strand with **no night rows at all**, whose nights come from the stay envelope,
and a strand whose rows are all readable but **do not add up**.

## INV-MOD-046

**Retired by #4344 (wave C1 of #4302, D6): the control and its route are gone.** **The second act cannot change what
anybody owes, and that is arithmetic rather than policy.** With every held night asked for, nothing counts as already known
and nothing is being settled, so the target is the stored total flat and the
writer re-bases that total to the number already on file. What it CAN do is
re-apportion, within that fixed total, what each night is recorded as having sold
for — which is the officer's judgement, is what a mismatch needs, and is why the
audit entry carries the previous per-night values as well as both totals. The
guarantee is about what anybody OWES and is deliberately no wider: two readers
elsewhere count night rows or sum them inside a date window, so a member's
nomination nights and which month income lands in can both move. Analysed in
[`CONCURRENCY_AND_LOCKING.md`](../CONCURRENCY_AND_LOCKING.md).

**Its fence is eligibility, not arithmetic.** A strand the exactness classifier
calls `exact` is refused outright, so this is not a general re-pricer; so is a
strand whose stored total is not usable money, which is #2745's territory and not
this act's. It writes through the same single writer as the settle path, on the
same compare-and-set basis, and creates a night row only where the strand holds
that night through its envelope with no row behind it — which cannot move a
capacity count, because those are exactly the nights the guest already occupies
(`INV-CAP-032`).

## INV-MOD-047

It binds every writer of `BookingGuestNight.priceCents`, not only the five edit
doors — a wholesale night-row rewriter destroys a blank exactly as effectively as
an edit does, and two of them exist outside the edit paths. Both are named here,
with what was done about each, because an enumeration claimed to be complete and
missing a writer is worse than no enumeration:

- **The waitlist offer-time reprice** (`repriceWaitlistCandidate`,
  `src/lib/waitlist-nights-left.ts`) re-bases the whole stay at current rates, passing no
  locked prices and rewriting every night row. It is fenced (#3166): a booking
  carrying a night with no known sold price is offered at its stored snapshot
  instead, and the reprice is declined rather than attempted. It was REACHABLE:
  before #4317 an admin edit could park a `WAITLISTED` booking, leaving `NULL`s
  this sweep would have turned into guesses. Approval only
  deletes passed nights' rows (`INV-CAP-044`).
- **The booking-request approval preservation path**
  (`src/lib/booking-request.ts`) deletes and recreates an existing hold's night
  rows at the approval's own prices. It is NOT fenced, and the reason is that it
  can never meet a blank: only an edit parked before #4317 wrote one, a hold is
  created and kept in `AWAITING_REVIEW`, and that status is in neither
  `ADMIN_FUTURE_EDIT_STATUSES` nor `IN_PROGRESS_EDIT_STATUSES`, so every edit
  door refuses it — `adminOverride` included. `booking-edit-policy.test.ts` →
  "a booking-request hold is not editable" fails the day that stops being true.
  It is **not** exempt on the ground that its figures are a person's: the school
  approval pipeline writes engine prices off the season table whenever
  `BookingRequest.priceCents` is null, and `buildApprovalGuestNights` falls back
  to an even split of the total across the nights. Both are things this rule
  prohibits; they are simply out of its reach here.

## INV-MOD-048

NOT GATED, and named rather than left to be discovered. Both are outside this
rule rather than exceptions to it, because neither values a historical night:

- **The admin "shift dates only" override**, `adminShiftBookingDates`. Every cent
  is frozen by construction — booking totals, per-guest `priceCents` and every
  `BookingGuestNight.priceCents` are carried across the translated stay verbatim,
  a stored `NULL` included. It reconstructs nothing, so there is nothing for this
  rule to gate.
- **The waitlist offer-time reprice** re-bases the whole stay at current rates by
  design (the offer is a new price the member has not yet accepted) and, since
  #3031, writes the per-night rows it prices so the next edit reads real
  evidence. It values no historical night, so this rule does not reach it — but
  it IS bound by the blank clause above, and is fenced accordingly (#3166).

## INV-MOD-049

### Three limits this rule does NOT close, named rather than left to be found

Each is a real edge with a real reason for being left alone. None is a defect
disguised as a decision, and none is a follow-up hiding in prose — a change that
removes any of them is a change to the rule above, not a tidy-up.

- **Legacy (only a review raised before #4317 can be open): a member can still
  be asked for, and pay, the PRE-EDIT price while it is.** A parked shortening
  left `Booking.finalPriceCents` at the figure it had before, and no payment path
  is fenced on an open review. That is deliberate: the stored total IS the last figure a person stood behind,
  the review exists precisely to settle the difference afterwards through
  `chooseEditReviewSettlementRoute`, and fencing payment would strand a member
  on a `PAYMENT_PENDING` booking they cannot pay for, on a booking the club then
  holds no money against. Since #4344 wave C2 the member is no longer shown a
  pending-review banner or email note; #4343's clean-up left no review open.

## INV-MOD-050

- **A placeholder→member link (#2337) lands whole again** (#4317). A parked edit
  used to write the identity columns while freezing the price and the
  rate-membership-type snapshot, leaving the strand member-flagged at the
  non-member figure until the review settled. No edit parks now, so the link's
  deliberate reprice is charged and the snapshot is written.

- **An other-club rate tick is honoured on every pre-check-in edit.** #3214
  refused the whole edit, ticks and lodge together, when it would park; that
  refusal went with the parking. The in-progress refusal (`INV-MOD-035`) stands,
  because the in-progress planner prices the stored rows, not the election.

## INV-MOD-051

**What is left of "parked once, parked for good"** (#4317): nothing. #3191 and
#3214 let a person supply a parked strand's per-night figures; #4317 removed the
need, because every edit values a strand's nights from its stored total and
re-writes its rows. A booking parked before #4317 prices normally on its next
edit, carrying its frozen headline's gap rather than settling it.

A negative or non-integer stored row is still an ABSENCE of usable evidence,
never a price: trusting one inverts an edit, so giving a night back would charge
the member. `valueStrandNights` treats it as unvalued, and an edit that
re-writes the strand's rows writes them at their values, so such a row is
replaced then. A negative stored guest total (D11), which the database forbids,
refuses the edit; correcting one is #2745's audited decision.

Quote and apply consume the identical priced result, so a preview can never show
a price the save would not charge.

## INV-MOD-052

Pinned by `booking-edit-guest-ranges-sparse.test.ts` (the in-progress planner on
every shape #4317 prices, T1 to T9, in hand-worked dollars against a valued-money
oracle), `booking-edit-quote-save-parity.test.ts` (six stored shapes by three
edits, preview against save), `booking-guest-removal-exact-credit.test.ts`,
`guest-removal-minors-alert-route.test.ts`, and the valued-reader and no-park
censuses in `in-progress-edit-sold-price-census.test.ts`. The other doors are
pinned where each lives: the pre-check-in edit in `batch-modify-payment.test.ts`,
its preview in `phase2-guest-subscription.test.ts`, the date change in
`fix-mod-payment.test.ts`, the guest add in `guests-add-notify-choice.test.ts`
and the acceptance re-price in `guest-acceptance-reprice-settlement.test.ts`.
Against a real server, `edit-auto-pricing-doors.realdb.test.ts` drives the
removal, date, batch and in-progress doors and the ledger reversal.

The legacy OPEN-review lookup and queue stay pinned by
`edit-financial-review.test.ts` and `edit-financial-review-races.realdb.test.ts`, and the waitlist offer sweep's
refusal to reprice over a blank by `waitlist.test.ts`.

## INV-MOD-053

The removal's pricing is pinned by `booking-guest-consent-authority.test.ts`
(the consent decline and the expiry sweep remove the guest, credit its stored
total and raise nothing) and by `guest-removal-minors-alert-route.test.ts`, which
drives the real route and asserts the guest is deleted at that credit with the
remaining guest locked at its valued nights, and that a review raised before
#4317 still refuses the removal.

**Retired, wave C1 (D6, #4344).** THE SECOND ACT and its test were deleted with
the officer review; `retired-edit-review-screens-census.test.ts` keeps its route
and screens from coming back.

## INV-MOD-054

**Legacy, wave C (D6).** The REPAIR is pinned by
`stored-night-price-repair.test.ts`, whose last block is the proof that matters:
it takes a strand this rule's own classifier calls `unusable`, runs the real
writer over a store that applies the same fences the database does, and asks the
same classifier again - so "a booking whose blanks are all cleared is exactly
priced" is measured rather than asserted. The
no-derivation and reconciliation rules are mutation-verified in the two blocks
above it, and `stored-night-price-repair-census.test.ts` is what stops a second
writer appearing.

## INV-MOD-055

**The BOOKING ITSELF is re-priced from its strands when the review is settled or
dismissed, and afterwards it is required to agree with them** (#3219, epic
#2797; owner decisions 2 and 5 September 2026). Legacy: settles tasks raised
before #4317. A parked edit froze the booking's four money columns, correctly: a
parked edit was precisely one whose money nobody could compute. Nothing thawed
them when the review settled, so the headline and the nights were left
disagreeing permanently, with nothing reconciling them.

Five things about that re-price are load-bearing:

- **all four columns, or none.** `Booking.totalPriceCents` is the sum of its
  strands' `BookingGuest.priceCents`; `discountCents` and the signed
  `promoAdjustmentCents` are what the promotion now comes to; and
  `finalPriceCents` is the total plus the adjustment, through the tree's one home
  for that relation (`bookingFinalPriceCents`, `INV-SSOT-001`, #3260). Moving one
  without the others trades one disagreement for another — `priceDiffCents`, the
  number every settlement decision reads, is built from `finalPriceCents`;
- **recomputed from the strands, never derived by applying the settled amount.**
  The repair also runs on a **dismissal**, whose audit entry says that nothing
  moved: there is no delta to apply there and the figures must still come back
  into agreement. A delta is also wrong wherever the park left
  the headline out of step by more than this settlement moves — a parked guest
  REMOVAL, whose structural half commits and takes the strand away while the
  frozen headline still counts it (#3257);
- **the promotion FOLLOWS THE STRANDS** (owner, 5 September 2026), through
  `recalculateBookingPromo` — the same recompute every other writer of these
  columns uses. Carrying the frozen adjustment through is not merely stale, it is
  unsound: two guests at $100 with a valid 75%-off code carry a $150 discount
  against a $200 total, so removing one and recording the other at $100 would
  store MINUS $50 — a shape no other writer can produce and one the money
  invariants have no form for. Re-applying the code to the new total gives
  $75 off $100 and a stored price of $25. A non-negative stored price is
  therefore structural rather than policed, and the assertion beside the write
  exists only because this is the one column shown able to go negative;
- **the recomputed price GOVERNS EVERYWHERE** (owner decision D1, 5 September
  2026), including the cancellation refund cap, Internet-Banking reconciliation's
  amount law, the unpaid-invoice clearing credit note, per-night revenue
  allocation and member lifetime spend. One rule; no reader gets its own. This
  accepts, deliberately, that a member who paid $240 and had a guest removed on a
  DISMISSED review is refunded $120 on a later full-refund cancellation — and it
  requires that consequence to be VISIBLE rather than silent, which is why the
  re-price writes a `PRICE_REBASE` row into the booking's own history with the
  figures before and after, and why a closure that issues no Xero document
  records the resulting invoice divergence on that row and raises its audit entry
  to `critical`. A closure that issues one names the settled share, never the
  re-priced strands (`INV-MOD-058`);
- **in the same transaction as the strand write**, under the claim that write
  already holds, fenced on all four columns. Under the completion's `lock(1)`
  (#3582) edits queue; a lock-free writer that moved any of them is a 409 that
  rolls the completion back rather than a lost update, and the repaired
  strand must be one
  of the booking's own at the value just written to it — nothing else
  cross-checks a review context's strand id against its task's booking.

**The night prices are MANDATORY where the price boxes are offered** (owner
decision D2, 5 September 2026), on a dismissal as well as a completion: a review
whose boxes are shown cannot be closed while they are blank. "Where the boxes are
offered" is structural, not a carve-out list — they appear only for a
review naming a guest strand with genuine blank nights whose other nights are
readable and whose stored total is usable money — so a total mismatch with no
blanks, damaged rows, a removed guest whose rows the edit deleted, the "a
different guest is the problem" item and #3213's withheld-share notice are all
exempt by construction and close exactly as they did before. The refusal is the
sentence the officer was already shown at the moment of decision, said once
(`INV-SSOT`).

**Since #4317 the re-price values every strand's nights** (`INV-MOD-028`, owner
decisions D1 and D5) and re-bases the total to the sum of the guests' stored
totals, so a closure no longer leaves a frozen headline. A headline an earlier
close never re-set is re-based once by `bookings:edit-review-cleanup` (#4343),
through this same writer, and that run moves no money. It
declines only for a negative stored guest total, which the database forbids.

**The trigger is a parked review CLOSING, not a strand being repaired** (owner
decision, 7 September 2026; #3257). The re-price used to be invoked from the
night-price repair, so it ran only where the price boxes were OFFERED — and two
reachable shapes of a parked guest REMOVAL offer none, which is exactly the case
whose structural half commits and takes a strand away while the frozen headline
still counts it:

- **the departing strand is the unreadable one and every remaining strand is
  exact.** The guest is deleted in that same transaction, so no boxes are
  offered, and the survivors reconcile, so this one re-prices;
- **a remaining strand holds no night rows at all** while carrying money. Boxes
  appear only for genuine blank nights, so this one closes with none and, since
  #4317, re-bases from its stored total.

Both used to leave the headline counting a strand the booking no longer has. The
condition is now the task's KIND: every `EDIT_FINANCIAL_REVIEW` closure re-prices,
and the night-price repair is the optional half of it. One consequence is
load-bearing:

- **a closure that recomputes the figures already stored writes no
  `PRICE_REBASE` history row.** That is the ordinary outcome, and a history row
  recording no change would be noise. The audit entry records the closure
  either way, and says which of the two happened.

## INV-MOD-056

**Historical price evidence is operation-grain aware, and review re-base
records the fresh build-up it computes** (#3277, programme #3272;
owner-approved blueprint, 12 September 2026). Since #4317 neither an edit nor
the legacy review re-base reads night provenance: both value nights by
`INV-MOD-028`, and the re-base's base is the guests' stored totals.

A whole-guest operation may use `BookingGuest.priceCents` when it is valid
integer cents, so a guest whose historical nights were `EVEN_SPLIT` can still be
removed using the exact stored guest total. An individual-night operation also
requires every relevant night to carry `SOLD` or `OFFICER_PRICED` provenance;
`EVEN_SPLIT`, `UNKNOWN`, missing, partial, or non-reconciling rows yield a typed
unknown result. The night-price provenance census is its one remaining reader.
A booking-wide headline or promotion-aggregate check never upgrades evidence at a
finer grain. Every caller must name its grain; there is no default that can turn
unknown provenance into evidence.

Review re-base remains a writer, not a historical reader conversion. It
recomputes the promotion from the surviving strands, records a fresh adjustment
build-up, then compares that build-up before the fenced headline write. Stored
money may govern only when byte-identical to the recomputed result. Otherwise
the recomputed result wins through a classified compatibility fallback, and the
source, reason, and both cents figures are copied into the existing audit
metadata and any `PRICE_REBASE` history row.

## INV-MOD-057

**Which bookings may be cancelled has one home, and the member-facing doors
read a named subset of it** (#3497; owner decision Option B, 19 September
2026).

`CANCELLABLE_BOOKING_STATUSES` in `src/lib/booking-cancel-eligibility.ts` is
the one answer to "may this booking be cancelled?"; the cancel service reads it
at its outer guard and its single-flight re-check, and every internal or officer
caller (request decline, hold release, review reject, account deletion) cancels
from that full set. `MEMBER_CANCELLABLE_BOOKING_STATUSES` is derived from it —
never restated — as the service set minus `AWAITING_REVIEW`, and governs every
member-facing door: the booking page's Cancel button (`canCancel`), the
cancel-preview route, the member cancel route's `enforceMemberCancelDoor` guard,
and the notes editor that `canCancel` draws. No door states a status list of its
own.

The one exclusion exists because withdrawing a parked booking is the reviewing
officer's Reject, which cancels through the service and records the decision.
Ending a booking (`CANCELLED`, `BUMPED` or deleted), whoever ends it, ends its
review's wait: `reviewAwaitsOfficerFilter` and `reviewAwaitsOfficer`
(`booking-request-queue-where.ts`) take it off Approvals and refuse a decision,
and `adminReviewStatus` is left as it was (ALP-1356). The member is told so in the
one refusal sentence (`memberCancelRefusal`), which the preview and the cancel
route share.

Pinned by `src/lib/__tests__/booking-cancel-eligibility.test.ts` (every
`BookingStatus` at every door, as one table, plus the subset and the exact
derivation) and the #3245 census in
`booking-edit-eligibility-one-home.test.ts`, which refuses a hand-written
status list near a booking door. Member guide:
[`changing-or-cancelling-a-booking.md`](../user-guide/changing-or-cancelling-a-booking.md).

## INV-MOD-058

**A booking edit stores the lines its price delta is made of, and every reader
of them reads the same rows** (#3530, programme #3527; owner direction, 20 Sep
2026).

`BookingModification.priceLines` holds the signed lines behind
`priceDiffCents` — per guest category × rate × unit price × nights, plus
promotion deltas — computed at edit time by `diffBookingPricing` in
`booking-modification-lines.ts`, the one home for their shape, sum rule, parser
and sentence. The audit row, the booking's history and the Xero supplementary
invoice and credit notes read those rows; none derives its own. The member word
is `describeGuestRateMembershipLabel` (#2543).

The lines are **narration**: `priceDiffCents` stays the figure settlement
reads; no idempotency key or outbox payload carries a line; the row is
immutable.

Rules: night prices are gross; the promotion is a signed `PROMO_DELTA` line per code;
a kept night at the same price and category cancels; a repriced night is one
removed and one added, never netted; runs are cut by `splitNightsIntoPriceRuns`,
as on the invoice. A before-night is its `INV-MOD-028` value, whatever its
provenance (#4317); an unpriced night yields **no** lines; lines not summing to
`priceDiffCents` are not stored
(`INV-MONEY-003`). NULL means "no itemisation", never `[]`.
`computeModificationPriceLines` stores NULL on any failure and
`resolveModificationDocumentLineItems` sends the single line
(`NARRATION_UNAVAILABLE`): narration never fails an edit or document.

A Xero document is itemised only when `selectModificationDocumentLines` finds
the rows explain exactly what it bills: Σ lines + Σ COMPLETED review shares =
`priceDiffCents` — each share one line, `Adjustment agreed with member:
<note>`, never a guest-night line invented from it — and the figure =
`priceDiffCents + changeFeeCents` (negated on a credit note). Otherwise today's
single line, the reason under `requestPayload.priceLines`. Never a partial set.

Pinned by the `booking-modification-lines`, `booking-modification-document-lines`
and `xero-modification-line-items` suites, one sum assertion per edit site, and
the supplementary-invoice and refund-document suites.

## INV-MOD-059

A booking guest's dietary/allergy value (`BookingGuest.dietaryRequirements`,
#3029) is a SNAPSHOT of one stay. Who may read it is `INV-PRIV-022`; this is its
lifecycle.

- **Seeded once**, when the row is first created, from the linked member's
  CURRENT profile value, only while the toggle is ON (read before the
  transaction, `INV-LOCK-004`), and never while
  that member's consent to be on the booking is PENDING. A non-member starts
  empty. Turning the toggle ON backfills nothing.
- **Independent afterwards.** A profile edit never rewrites it; the one admin
  edit (`bookings:edit`, matched to the occupant the editor saw) never writes the
  profile and is not a booking modification (`INV-MOD-001`).
- **Preserved** by date moves, removal, promotion, price repair and
  arrive/depart, which never name the column.
- **One same-occupant rule** (`isSameBookingGuestOccupant`): the same member id;
  for a non-member, a generated placeholder being named, or the same name or an
  unambiguous spelling correction at the same age tier. A non-member renamed
  (modification or school list), rewritten or linked to anybody else loses the
  value; a member now on the row is seeded from their own profile. A row that
  passes keeps its value, and one becoming a member's is filled only if empty,
  as a granted consent is.
- **Rebuilds carry by identity, never position.** An approval that rebuilds
  or rewrites a held party locks its rows first; a rebuild carries a value only
  on a member id, or an exact non-member name and tier, unique on both sides.
  The cross-lodge offer carries every row; an admin copy re-seeds
  (`INV-GUEST-011`).
- **Limits.** Any hold release (correction, release route, quote expiry,
  cancellation) strands a value entered on the held booking; the next hold
  starts afresh. Drain limits: the migration ledger.

Pinned by `member-dietary-booking-lifecycle.test.ts` and the writer census in
`member-dietary-access-census.test.ts`.

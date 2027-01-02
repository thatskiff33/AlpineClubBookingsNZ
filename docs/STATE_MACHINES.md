# State Machines

This is a first-pass map for review planning. It intentionally marks uncertain
or implementation-specific details as "to verify in later review" rather than
inventing certainty.

## Booking Lifecycle

Every cancellation returns its promo uses in the transaction that writes
`CANCELLED` (`INV-MONEY-005`, #4909). A lost claim releases nothing. The
`cancelled-booking-promo-release-census.test.ts` census classifies every writer,
including quote holds, split children and cross-lodge replacements that cannot
carry codes. Member cancellations, bank hold expiry, card capacity voids, Xero
late-capacity cancellations, organiser child cancellations, past-date waitlist
expiry and legacy draft rejection use the shared transaction-bound release.

Known schema statuses: `DRAFT`, `PENDING`, `PAYMENT_PENDING`, `CONFIRMED`,
`PAID`, `BUMPED`, `CANCELLED`, `COMPLETED`, `WAITLISTED`,
`WAITLIST_OFFERED`, `AWAITING_REVIEW`.

```text
DRAFT -> PENDING or PAYMENT_PENDING -> CONFIRMED or PAID -> COMPLETED
PENDING -> CONFIRMED/PAID or BUMPED/CANCELLED
WAITLISTED -> WAITLIST_OFFERED -> CONFIRMED/PAID or WAITLISTED/CANCELLED
AWAITING_REVIEW -> PENDING or PAYMENT_PENDING (officer approval after quote acceptance, the only writer of this transition, #3415) or CONFIRMED/PAID or CANCELLED
```

A parked booking stays `AWAITING_REVIEW` until an officer decides, whatever the
non-member hold setting (`INV-MOD-013`; ALP-1276). Two payments started before
the park can still settle it to `PAID`, with the review left open: a card payment
at the unchanged price, and a bank transfer Xero reports on an Internet Banking
booking.

One edit opens a review without parking. When someone leaves an unpaid booking
that holds no beds (a self-removal, a declined or a lapsed consent) and the lodge
has no room for whoever is left, they come off, the review opens `PENDING`, and
the booking keeps its `DRAFT`, `PENDING` or `PAYMENT_PENDING` status and its hold.
It holds no capacity (automatic allocation may still give it provisional beds, as
for any unpaid booking, and a booking that holds its place takes them first) and
takes no new payment, no edit settles it at $0, and the
confirm-pending job skips it, until an officer decides. A later date change or
added guest still recalculates its hold as for any unpaid booking, and a `DRAFT`
still expires. A `PENDING` or `PAYMENT_PENDING` one cancelled before an officer
decides leaves the Approvals tab, its review stays `PENDING`, and neither
decision can be made on it (`INV-MOD-057`). Approval keeps the status too, and the next step then checks for room
as it does for any booking without beds, except that one owing nothing is booked there
and then (`INV-MOD-065`). An owner's or officer's own edit is
refused instead, an officer's edit of a `DRAFT` included (ALP-1283).

A member's new draft with a child's night no adult covers does the same (ALP-1283). `createDraftBooking`
checks the party's own nights under the lodge lock. With room the draft is parked
in `AWAITING_REVIEW` with its beds and no expiry. With none it is saved as
`DRAFT`, its review `PENDING`, with no beds and the ordinary 72-hour expiry, so
the nightly clean-up can delete it before an officer decides. The officer's card
and the booking page both give that time. Approval leaves it `DRAFT` and does not
extend the 72 hours; paying then needs room. A decline cancels it.

An unpaid approved request booking stays `PENDING` through an edit that does not
park it for review, and officer approval releases a parked one to `PENDING`, not
`PAYMENT_PENDING`, so it keeps its beds and payment deadline (`INV-MOD-013`,
`INV-MOD-018`; ALP-1255). That release first checks, under the lodge lock, that
the party still fits its own nights or carries an overbooking stamp
(`requestBedsAtRelease`). If the lodge no longer has the beds it is released to
`PAYMENT_PENDING`, which holds none. The officer is told on screen and the audit
entry records it, unless an admin capacity hold still holds the beds. One an
older edit had already moved to
`PAYMENT_PENDING` has no deadline, or has an account-credit election, and is
released to `PAYMENT_PENDING` as before (`wasParkedAsUnpaidApprovedRequest`).

A status is the booking's lifecycle, never proof of payment (#4069,
`INV-PAY-159`). `CONFIRMED` can owe a whole bank transfer: the bed-holding
Internet Banking switch, a saved-card claim mid-charge, or an approved
whole-lodge request with no `Payment` row. `PAID` with a `PARTIALLY_REFUNDED`
payment can be fully covered at a lower price. Whether a booking is covered is
read from its cash records by `readBookingCashCover`
(`src/lib/booking-cash-evidence.ts`), which can also answer that the records
cannot prove it. The decisions that still read status are listed in
[`design/paid-from-cash.md`](design/paid-from-cash.md).

`AWAITING_REVIEW -> CANCELLED` is an officer's or the system's arc (review
reject, request decline, hold release), never a member self-cancel: the
member-facing cancel doors read `MEMBER_CANCELLABLE_BOOKING_STATUSES`, which
excludes it (`INV-MOD-057`, #3497).

### Joining a group with a child's night and no adult (`INV-HOST-060`)

A join whose own party leaves a child a night with no adult is created
`AWAITING_REVIEW`, whether the joiner signed in or confirmed from an emailed link, in
place of `PAYMENT_PENDING` or `PENDING`. It holds its beds, has no payment link and is on
no organiser bill. An officer's approval, always with a written reason while nights are
listed, moves it to `PAYMENT_PENDING` (a free one is booked); a rejection cancels it.

### Approving a request with a child's night and no adult (`INV-HOST-061`)

A public request (`PRICED` or `ACCEPTED`) whose party leaves a child a night with no adult
changes no state until the officer gives a reason for the nights shown: the approval
answers 409 and rolls back, so the request and a held `AWAITING_REVIEW` booking stay as
they were. With the reason it becomes `CONVERTED` and its booking `PENDING`, as any other,
with the review already `APPROVED`. A school request is never stopped: it becomes
`CONVERTED` and its booking `CONFIRMED`, and a gap opens a `PENDING` review that blocks
check-in only.

### Minimum-stay exception foundation (#2363)

A minimum-stay violation causes **no booking-state transition** in this release.
Member booking create, member group join, and ordinary date modification (on the
live `modify` route as well as `modify-dates`) keep their blocking HTTP 400
behavior for non-admin actors. The public non-member group join now blocks at
both of its stages: the staging request never reaches `GroupBookingJoin` (no
token, no row, no email), and the verification step re-reads the current policy
set and returns a 409 `minimum_stay` outcome instead of creating the non-login
member, the PENDING child booking, the PENDING payment and the pay link — so a
rule tightened during the link's 48-hour life fails closed rather than admitting
the stay. Quote and policy-check endpoints return advisory facts, and the
booking wizard continues to show the existing message without advancing. The
authenticated responses now carry a frozen `exceptionReview` whose violations
include the policy version, so the later workflow can present one combined
review without reconstructing what the member encountered; the two PUBLIC
non-member group-join stages deliberately carry none of it — they answer with a
generic sentence and their code/outcome, and the snapshot reaches the club only
through the server log line each stage writes.

Accepting a waitlist offer can also end in **no transition at all** without
being a refusal: the same-lodge minimum-stay check runs on an unlocked read
before the claiming transaction, so the claim refuses with `CONFIRM_RETRY`
(HTTP 409) when it finds a live offer the check never classified — an entry the
offer sweep moved `WAITLISTED -> WAITLIST_OFFERED` in between, or one that
became a cross-lodge offer. Nothing is written, so the state machine is exactly
where it was and the member simply confirms again.

The `HOLD`/`NO_HOLD` value in that snapshot is policy metadata today. No
exception request is persisted and no capacity is held or released because of
it. #2365 adds the durable request/approval states, revalidation, and capacity
reservation rules. Until that work lands, capacity exhaustion, subscription or
membership refusal, duplicate member-night, authentication, payment, privacy,
invalid-date, and data-integrity failures remain hard stops with no transition
into review.

### Adult-member hosting review (#2364)

In `ADMIN_REVIEW_REQUIRED`, an adult-member hosting hazard causes **no
booking-state transition**: the booking exists and a review lives beside its
lifecycle in dedicated columns. In `ENFORCED`, the non-compliant create or
modification instead rolls back with the waivable 409 and may enter the shared
policy-exception request lifecycle; no booking transition is invented for a
write that did not commit. Once a booking exists through review mode, an approved
exception, or an explicit admin on-behalf reason, its hosting review has this
small state machine:

```
(none) -> PENDING            a hazard appears on a booking that had none
(none) -> APPROVED           create only, and only with an explicit admin
                             on-behalf reason recorded against it (D-R4)
PENDING|APPROVED|REJECTED -> (none)
                             current facts cover every affected night, or the
                             policy stops applying to this booking
PENDING|APPROVED|REJECTED -> PENDING
                             a MATERIALLY different hazard replaced the recorded
                             one (a different uncovered guest-night set, or a
                             different policy revision); the previous decision is
                             dropped with it
```

Two of those edges are the whole point. Clearing is automatic and needs no admin:
adding an adult member to the booking, adding eligible same-owner cover at that
lodge/night, removing the last uncovered guest, moving the nights, reinstating a
cancelled member, switching the policy off, or moving the booking to a lodge that
never had the rule all end the hazard the next time a relevant path touches it.
Reopening is deliberately NARROW: a renamed guest, or an extra host on an
already-covered night, is the same hazard and does not re-prompt an admin who has
already decided.

"Touches it" includes touching its #738 SPLIT SIBLING. The child borrows its
parent's adults, so the parent's own nights and guests move the child's answer;
every mutation path therefore re-derives both halves in one transaction. A
sibling always enters at PENDING — the `(none) -> APPROVED` edge needs an
explicit reason from the admin who was asked, and nobody was asked about a
booking they only reached through another one.

An accepted booking that later loses same-owner cover has a separate durable
incident lifecycle, still without changing `Booking.status`:

```text
(none) -> OPEN                 committed cover loss is reconciled after the write
                               cause: OFFICER_OVERRIDE | SYSTEM_CHANGE |
                               OWNER_DECLINED_LINKED_MOVE (INV-HOST-052)
OPEN -> RESOLVED               COVERAGE_RESTORED | BOOKING_AMENDED |
                               EXCEPTION_APPROVED | BOOKING_CANCELLED
RESOLVED -> OPEN               a later materially different uncovered state appears
```

The cause is recorded, never inferred, for the reason the resolution is: a
member's deliberate decision and an automatic change are the same absence of
cover and a very different story for an officer, and the count of each is what a
club uses to judge its own setting. `OWNER_DECLINED_LINKED_MOVE` (#3232 D3,
#3241) is the owner who was offered the linked move on their own other booking
and chose to move only the one they were editing; the decline arm of the offer is
its ONE writer, and the incident's audit history records the decision in words
beside it. It was REGISTERED ONE RELEASE BEFORE IT WAS WRITTEN, because the
colour draining during a deploy cannot deserialize a third label and the fold
read that drives this whole lifecycle selects `cause` — so a declined offer was
stored as `SYSTEM_CHANGE` until the writer shipped. `INV-HOST-052` is the rule,
the sequencing a new value of this enum owes, and the one-writer census.

A row that reaches several of the owner's bookings gives its cause and reason only
to the booking it is about, and the fold promotes by how much a cause explains —
`OFFICER_OVERRIDE` over `OWNER_DECLINED_LINKED_MOVE` over `SYSTEM_CHANGE`, never
downhill — so for one uncovered state the explained account survives whichever
drain arrives first (`INV-HOST-053`). A materially different uncovered state is a
new state and takes the incoming cause whatever its rank.

Adding a new active covering booking therefore resolves the existing incident as
`COVERAGE_RESTORED`; it does not cancel or recreate the dependent booking. The
queue item that drives this transition is part of the mutation transaction. Under
#2597, a member-standing fan-out first locks its subject `FOR UPDATE NOWAIT`, then
an ordinary producer locks its exact owner/actor Member participants with sorted
`FOR KEY SHARE NOWAIT`. A booking-request hold takes its lodge key and the exact
linked members `FOR KEY SHARE`, then re-reads every row as active and unarchived
before its versioned claim or any guest creation. Hold-first makes the standing
mutation retry; standing-first makes the hold wait and then refuse the now-inactive
member in every hosting consequence mode. Member merge takes its participant set
`FOR UPDATE`, all at once and never holding one row while waiting for another
(#4855), re-plans, refuses if any row still names the loser, and sweeps late owner
and actor rows before deleting the loser. If either side cannot prove the exact attribution, the complete mutation
returns the safe retry outcome and none of the booking, member, queue or incident
states advance. Merge-generated work is actorless; the critical `MEMBER_MERGED`
audit remains its human attribution.

The “complete mutation” above means the database transaction that contains the
queue write; it is not a promise that an earlier provider or workflow phase can be
undone. Two interactive boundaries expose that distinction explicitly:

```text
Stripe capture succeeded -> confirm-payment participant retry
  -> paymentReceived=true, finalisationPending=true
  -> keep payment UI in place; check booking/payment status before retrying

Xero contact fetched -> local member created -> Xero contact linked
  -> subscription refresh participant retry
  -> memberImported=true, xeroContactLinked=true,
     subscriptionRefreshPending=true
  -> select the created member; repair subscription history; do not import again
```

Booking-approval (including admin waitlist force-confirm), member draft-confirm,
public-request and Xero action consumers announce the fixed 409 in a permanently
mounted alert and focus/scroll the action failure. A participant-fence retry that
proved rollback may restore its control. A network or unreadable waitlist
response cannot prove that, so the member-facing offer suppresses another
confirm and offers only **Reload booking status** until canonical state is read;
the zero-dollar draft and admin waitlist surfaces likewise describe the outcome
as unverified and require reload/status verification before retry. Ordinary Xero
subscription-history failures still complete the import with the existing repair
warning; only the participant-fence code takes the fixed 409 path.

The hosting review itself never reuses the shared `AWAITING_REVIEW` booking status
or the minors-only check-in block. An enforced refusal may instead enter the
durable booking-policy exception lifecycle, whose frozen capacity choice,
approval/revalidation transitions, and member/officer actions are documented in
the policy-exception sections above.

`DRAFT -> PAYMENT_PENDING` is also where a stored account-credit election is
spent (#2265). A draft carries the member's election on
`Booking.creditElectionCents` and consumes no credit while it may still be
abandoned; the pay path (`create-payment-intent`) advances the status, applies
the election clamped to the live balance and the price, and clears the column —
all in one transaction, so the transition and the money move together and a
retry cannot spend the election twice. When the election covers the whole price
the same transaction continues straight to `PAID` with a $0 SUCCEEDED payment
rather than minting a card intent — as does a draft that was repriced to $0
while the member was looking at the pay step. Any booking held in
`AWAITING_REVIEW` keeps its election through review and spends it on the
`AWAITING_REVIEW -> PAYMENT_PENDING` release instead — a transition only the
officer review route (`/api/admin/bookings/[id]/review`) writes, since every
edit door refuses `AWAITING_REVIEW` (#3500, `INV-MOD-013`); that release path claims
capacity before it settles (`checkBedsForPayment`: a booking whose beds are
already its own may pay on a full lodge, #1771, ALP-1288),
and refuses with a 409 (election intact, nothing charged) when the beds are
gone. A parked booking that owes nothing and is not invoiced or paid goes
`AWAITING_REVIEW -> PAID` on approval instead, its election cleared unspent, or
stays as it was with a 409 when the nights left have no bed (`INV-MOD-065`; a
booking request's own booking is left out). One whose review opened while it stayed
`PAYMENT_PENDING`, or `PENDING` with no non-member left, does the same. `confirm-draft` only ever settles a $0 booking, where credit has nothing
to pay, so it clears the election without consuming any. Under its locks it asks
again whether the booking is still a free draft with no open review, whether every
child's night has an adult or an officer's approval, and whether
the beds are still there. A refusal rolls back, so the draft is unchanged, and
gives its reason: the first three in the same words and status as before the
locks (`draftConfirmationRefusal`, `pricedDraftRefusal`), a full lodge as a 409. Only an unexpected
error is a 500 (ALP-1087).

A draft with a child's night no adult covers (`INV-HOST-058`) is refused by
`confirm-draft` and by the card pay step with the nights. Sent on with the member's
reason, free or priced, `confirm-draft` moves it `DRAFT -> AWAITING_REVIEW` with its
beds, or leaves it `DRAFT` with the review open, still expiring, when the lodge is
full. With every night covered by then, a member's reason is refused and nothing
changes: sending never confirms. A Full Admin acting for the member approves with a
reason instead: a free draft goes on to `PAID` in the same transaction. The route also
takes one for a priced draft, which stays `DRAFT` for the member to pay, but no screen
offers that. A `PENDING` booking whose last non-member has gone has no hold date and
no card is charged for it later: its owner pays for it on its booking page
(`isHoldPaidNow`). It is asked the same at that pay step, and its owner's reason leaves
it `PENDING` with the review open. Once an officer approves, the payment moves it to
`PAID`.

One with nothing to pay goes `PENDING -> PAID` in the edit that took the last
non-member off (`settleFreeHold`, `INV-MOD-065`), with its beds and a $0 payment. With
no room the edit is refused, unless the person is leaving or accepting; then it stays
`PENDING`. The hold job takes one left `PENDING`, by that or by a release before
ALP-1431: `PENDING -> PAID` with room, `PENDING -> CANCELLED` without. It never cancels
one that owes money, has an open review, or checks in today or earlier.

One waiting for its payment that an edit leaves with nothing to pay goes
`PAYMENT_PENDING -> PAID` in that edit the same way (ALP-1442, `INV-MOD-065`), by any door:
a guest removal, a declined or lapsed invitation, an acceptance that a code makes free, Edit
Booking and the date change. With no room, an owner's or officer's edit is refused. Someone
leaving or accepting is not, and the hold job never reads that status, so it goes
`PAYMENT_PENDING -> CANCELLED` there and then, its owner and the officers told, and a card
payment started and never captured goes to `FAILED`, as in any cancel. One already
invoiced, on a bank transfer or paid before stays `PAYMENT_PENDING` with a review open for an
officer, who declines it, or frees a bed, approves it and saves a change to it. So does one
hosting a group with a joiner still booked, paid or not, because a cancel would take
joiners' bookings with it; approving that one books it, unless it was invoiced or paid too. An invited adult's yes that ends a
child's review on a booking owing nothing settles it the same way, with a code or not; the
other half of a split booking, whose review the same yes can clear, is not settled by it.

Switching to Internet
Banking consumes the election too, so the Xero invoice is raised for what the
member actually owes; when credit covers the whole price there is nothing to
invoice, so the switch is refused and the booking is settled at $0 on the pay
step instead.

The election is WRITTEN by two producers: booking-create (draft save and
review-parked creates, #2265) and the edit path (#2266) — a member editing a
`DRAFT`, an actor editing an `AWAITING_REVIEW` or `PAYMENT_PENDING` booking.
The edit refuses to write a positive election onto any other status (notably
`PENDING`: `charge-saved-method` requires PENDING and consumes no election, so
no election-bearing booking may ever sit there; an unpaid approved request is
refused even when the edit parks it, because its release returns it to
`PENDING`) and clears it when the edit
itself settles the booking at $0. Members may edit their own `DRAFT` bookings
(#2266): a draft edit changes stored numbers only — no capacity claim, no hold
stamp, no change fee — and the `DRAFT -> PAYMENT_PENDING` / `confirm-draft`
doors keep enforcing capacity and holds exactly as above.

Every transition INTO a settled status clears the election if one is somehow
still on the row (#2319), because nothing reads the column after settlement and a
non-NULL value there would advertise an outstanding request forever:
`markBookingPaymentSucceeded`'s `PAID` claim (the door the Stripe webhook, the
session confirm, the payment link, the saved-card charge and the auto-confirm
cron share), the Internet Banking reconcile's `PAID` flip and its
late-capacity-failure `CANCELLED` flip, and the repriced-to-$0 auto-pay in both
modification services — the last of which is defence in depth: no edit reaches a
review-parked booking (#3500), so a stored election meets the $0 settle only if
some later writer lets one through. A clear on a $0 settle is
silent (nothing was owed); a clear where real money was taken writes a
`booking.credit_election.unapplied` audit row that the member's booking history
renders, plus an operator alert. `PENDING -> PAID` via the public payment link is
the exception that never needs it: that route refuses a booking carrying an
election outright rather than charging the pre-credit price.

A bank-transfer booking's charge is in the member-money journal before its
`PAID` (#4628, `INV-MONEY-045`): the transitions that issue its payable invoice
(the internet-banking create into `PAYMENT_PENDING` or `CONFIRMED`, the switch
to internet banking, the school pay-on-account approval) post R01; an edit or
`CANCELLED` before payment re-states it; and the later `PAID` (the settle, or
the Internet Banking reconcile's flip, which now writes the confirmation's
ledger lines as the settle does) links its lines to that charge rather than
charging again. Every writer that sets `PAID` or `CANCELLED` is classified by
`booking-sale-status-writer-census.test.ts`, which requires each posting write's
own function to call its poster at least once per write.

Waitlist confirmation and expiry serialize on the offered booking's lodge lock.
Confirmation re-reads `WAITLIST_OFFERED` and the deadline after acquiring the
lock and uses a status/deadline-guarded claim, so an expiry that wins first
cannot be resurrected. The route's separate zero-dollar `PAYMENT_PENDING ->
PAID` capacity claim takes global then lodge locks; if capacity disappeared,
it restores `WAITLISTED` in that transaction so normal re-offering can retry.
Generic `PAYMENT_PENDING` does not hold a bed.

Capacity-holding is not a pure function of status (#1254, refining #737). A
booking holds beds when its status is capacity-holding (PAID, COMPLETED,
CONFIRMED, AWAITING_REVIEW), **or** it is PENDING and is the converted booking
of a `BookingRequest` (an accepted-but-unpaid quote / approved request), **or**
it is PAYMENT_PENDING and carries an **admin capacity hold** (#1764,
`adminCapacityHoldAt` set — an orthogonal flag, NOT a status: the lifecycle
status keeps meaning what it means). Generic PENDING (split-booking children
#738, member "only-if-my-guests-come" holds) still does not hold and stays
bumpable, and PAYMENT_PENDING without an admin hold stays non-holding. The
single source of truth is `capacityHoldingBookingFilter()` in
`src/lib/booking-status.ts`; every availability query uses it.

Admin capacity hold interaction (#1764): Hold is admin-only
(`POST /api/admin/bookings/[id]/capacity-hold`), allowed only on a
PAYMENT_PENDING booking that does not already hold capacity, taken under the
per-lodge advisory lock with a capacity re-check (409 CAPACITY_EXCEEDED unless
an explicit overbook is confirmed, mirroring force-confirm). Unhold (`DELETE`
on the same route) takes the same lock, releases the beds and is refused (409)
once the booking holds capacity naturally — releasing a paid/confirmed booking's capacity stays
impossible. A natural transition (payment success -> PAID etc.) needs no hold
handshake: the filter's clauses are OR'd, so capacity is counted exactly once
and the hold record simply becomes inert; if a settlement failure later
reverts the booking to PAYMENT_PENDING (group-settlement reaper), the still-set
hold re-engages seamlessly — capacity was continuously held either way. Every
cancel-shaped transition (cancel routes, group-child cancel, settlement
reaper expiry, Internet Banking hold release, capacity-failed settlement)
clears the hold fields via the shared `RELEASE_ADMIN_CAPACITY_HOLD_UPDATE`
fragment — no orphaned holds. Both actions write audit rows
(`booking.admin_capacity_hold.placed[_overbook]` / `.released`). Consequence: an accepted-but-unpaid quote booking
keeps its bed until it is paid, expires, or is cancelled, and a later member
booking can no longer bump it. One deliberate exception (owner-ratified, #1317):
an accepted-but-unpaid hold is NOT protected against a *capacity reduction* — if
an admin lowers the lodge capacity for those nights below what is booked, the
`cron-confirm-pending` job bumps/cancels the still-unpaid hold at its hold
deadline (no charge). While it is `PENDING`, only an admin capacity cut can
reclaim the bed; competing member bookings, and a party an officer lets in over
capacity, cannot (`bedsLostToCapacityCut`, ALP-1288). Releasing one parked for
review asks again (`INV-MOD-013`). The admin "Confirm pending guests" override is
hidden, and refused with a 409, on such a booking when money is owed and there is
no saved card: its beds are already held, and the override would release them
(ALP-1255). Before the hold deadline's charge, free confirm, payment link or longer hold, the
job asks whether each child's night has an adult (`INV-HOST-058`). If not, it opens a
review and the booking stays `PENDING` with its deadline as it was; once an officer
approves, the next run carries on. A group joiner's own payment link asks it as well, and
opens the same review in place of a payment (`INV-HOST-060`). A gap never ends the hold, but an ordinary one
keeps no beds while it waits, so a full lodge still can. The override asks the
officer for a reason instead, on all three of its branches, each under both locks.
Otherwise the override
(`/api/admin/bookings/[id]/confirm-pending-guests`) now runs the same
global `pg_advisory_xact_lock(1)` -> per-lodge capacity-lock -> mutable re-read
and capacity re-check before flipping a booking to a capacity-holding status on
its zero-dollar and charge-saved-card branches, returning 409 unless an explicit
overbook is requested (#1366, #1881). Its
charge-saved-card branch follows the cron's claim-first shape (#1418): claim
`PENDING -> CONFIRMED` (hold cleared) under the lock, charge outside it, then
promote to PAID. A failed or requires-action charge releases the claim back to
`PENDING` with the hold restored and (on failure) alerts admins. The claim
stamps `Booking.savedCardClaimAt` and the release clears it, so a claim whose
release never ran is recovered by the cron (#4993, `INV-PAY-158`, "Stale
saved-card claim recovery" below); a captured
charge is durably recorded as a PRIMARY payment transaction before promotion,
so if the promotion fails the booking stays CONFIRMED holding its beds, admins
are alerted, and the Stripe webhook finishes the promotion idempotently —
captured money is never silently orphaned. One captured charge is the
exception (#4300, `INV-PAY-138`): a charge the settle refuses as
`superseded_capture` (an edit had replaced the payment it landed on) is going
back to the card, so the door releases the claim like a failed charge
(`PENDING`, hold restored, beds reconciled) for the next charge, and admins get
the `admin-superseded-capture-refused` alert. The cron and
`charge-saved-method` do the same. The next attempt
(`beginSavedCardChargeAttempt`) does not count that capture as money already
taken once its refund is in flight and owes back in full, so it charges as
usual. Otherwise it refuses, never charging on top: `superseded_capture_returning`
while only its cancel row names it, `superseded_refund_stopped` once its refund
will never run again (a person must act, from Refunds owed or Stuck States),
and `captured_primary_exists` for a capture owed back only in part. Whichever
refusal wins, the refusing door hands off every capture whose refund has not
started.

Split-booking guest-portion settlement with no card on file (#1967). A split
non-member child (#738) is normally auto-charged at its hold deadline to the
member's saved card inherited from the parent payment
(`savedPaymentMethodForBooking`, `src/lib/saved-payment-method.ts` — since
#3269 a card counts only with the `stripeSetupIntentId` that saved it beside it,
`INV-PAY-053`). But a `PAYMENT_PENDING` parent can legitimately
pay by **Internet Banking** (switch-at-pay flips the parent to `CONFIRMED` with
an IB-source payment), which leaves the parent payment with no
`stripeCustomerId`/`stripePaymentMethodId`; and a parent that paid by **one-off
card checkout** leaves a payment method Stripe refuses to charge again, which
#3269 reads as no card too — so either way the child resolves to no saved
card and is not `originBookingRequest`. Rather than stranding the guests (the old
`missing_payment_method` path only logged), `cron-confirm-pending.ts` now mirrors
the #707 request-origin path — but only for a **genuine split child whose parent
is genuinely settled without a card** (an IB-source payment on a live parent, or
a parent already `CONFIRMED`/`PAID`/`COMPLETED`). #796 group joiners also carry
`parentBookingId` but always have a `GroupBookingJoin` row written atomically at
creation; that row is the discriminator, and joiners keep the pre-existing
`missing_payment_method` log path. When the gate passes the cron extends the
hold, mints a tokenised `/pay/<token>` PaymentLink (reusing the #707 machinery)
so the member can settle the guest portion, and emails the member that link.
The **member email fires once per mint** — `mintSplitGuestPaymentLinkIfAbsent`
is guarded on the absence of an active (unrevoked, unused, unexpired)
PaymentLink for the child — while the **admin alert
(`sendAdminSplitSettlementUnpaidAlert`) follows a derived cadence** (#1993 Part
B): it fires on hold-extension windows 1, 2 and 3, then every 7th window
thereafter, capping the previously-uncapped ~2-daily alert. The window number is
a pure function of elapsed time — `floor((now − originalHoldExpiry) /
REQUEST_HOLD_EXTENSION_MS) + 1`, where `originalHoldExpiry` is re-derived (no
schema, no counter) as `max(checkIn − holdDays, createdAt)` — and the upstream
extension CAS still fires exactly once per ~2-day window, so a cron rerun in the
same window never re-alerts. If the parent is NOT settled (e.g. an abandoned-card
`PAYMENT_PENDING` parent), no link is minted or emailed — the guest portion must
not settle ahead of the member's own place — and the same capped admin alert
fires with parent-unpaid wording instead.

Payment-link recovery and supersession (#1967). Raw tokens are never stored, so
a minted-but-undelivered link would otherwise stall settlement forever behind
the active-link sentinel. Recovery is revoke-and-remint: (a) if the cron's
post-commit member email throws or is suppressed, the cron revokes the
just-minted link **by row id** (never the whole booking, so a newer concurrent
link survives) and the next extension run re-mints and re-sends; (b) the
on-demand button (`POST /api/bookings/[id]/send-guest-payment-link` →
`issueSplitGuestPaymentLink`) is a true send/RE-SEND — it revokes the existing
active link and mints+emails a fresh one atomically under the per-lodge
advisory lock, except that an active link minted within the last minute
short-circuits as just-sent (the double-click guard); (c) an EXPIRED link is
not active (matching #707's `expired_payable` re-issue convention), so a child
whose dates moved out after its link lapsed gets a fresh link, while a child
whose check-in day has already ended never gets one minted at all. Every mint
site (cron, button, `/pay` re-issue, and the review approval below)
revokes-then-creates under the per-lodge advisory lock, so at most one live
token can exist per booking. Conversely,
once a saved card appears (e.g. the member later pays the parent by card), the
cron's auto-charge claim revokes the child's active links inside the claim
transaction and the `/pay` intent path re-reads the link under the same lock —
the tokenised link and the saved-card charge are never both live. The on-demand
issue path refuses (`not_payable`) whenever a saved card exists for the same
reason.

A review approval's payment link (ALP-1281). Approving a booking whose owner
cannot sign in, and who still has something to pay (`PENDING`, or owed as
`isBookingOwnAmountOwed` reads it, `CONFIRMED` included), mints a fresh link after the
approval commits and emails it (`payment-link-review-approved.ts`). The older
link is revoked only by that mint. If the new link's email is not sent, the new
link is revoked **by row id** and the officer is told to contact the member, or,
if "No emails" held it back, that emails are off for the booking. The officer's
request waits 10 seconds for the email; after that the answer is "not
known yet", and the send, its audit row and any revoke still finish
(`booking-review-approved-answer.ts`).
Nothing sends that email, or the ordinary approval email, again later, though the confirm-pending job may send a
split guest booking its own link. The older link is left alone when no email is
wanted (the officer chose not to send one, or "No emails" is on), when the
owner's address cannot receive mail, when the booking has been paid or cancelled
meanwhile, when a `PENDING` booking has a saved card to charge or that charge is
in flight, when the booking is paid by internet banking (the club's invoice asks
for it), when a group's organiser pays for it, when the owner may sign in but the
email goes to another address, and when no link can be made: the check-in day is over,
an account-credit choice is unspent, the owner's sign-in state could not be
read, or the address held for an owner who cannot sign in is not their current
one (`isCurrentMemberAddress`: the inherited address while they inherit one).
In that last group the ordinary approval email asks them to contact the
club.

Reachable composite states (#1967): the parent and child settle independently,
so a child can be PAID while its parent is still unpaid (IB transfer never
reconciled) or after the parent is CANCELLED — the parent-cancel sweep
(`cancelLinkedProvisionalChildBookings`) only cancels children still PENDING
(and revokes their links); an already-PAID child deliberately survives, exactly
like any other paid booking (captured-money invariant), and needs the ordinary
cancel/refund flow if the party is not coming.

Terminal state at check-in (#1993 Part A, owner-selected Option 1). A split
child still `PENDING` (unsettled, no saved card) once its check-in day has ended
is **auto-cancelled** by the settlement cron: `PENDING -> CANCELLED`. The boundary
is the same one the link-mint stop uses — literally the same function,
`paymentLinkExpiryForCheckIn(checkIn, clubZone) <= now` (#2870), rather than the
same expression written out twice — so the two can never disagree about
"check-in has passed". The day ends in the club's **persisted** timezone
(`INV-CONFIG-002`), read once per cron run outside every transaction and threaded
in, because resolving it is a settings query and this decision runs under both
the global and the per-lodge advisory lock. Because the child holds no capacity this is
bookkeeping + notification, not a capacity change: under the per-lodge lock a
guarded `updateMany({ status: PENDING } -> CANCELLED)` CAS (count 0 => a payment
won the lock seconds earlier — `already_processed`, safe), then bed reconcile and
payment-link revocation, in the same transaction, whose last write records the
two notices below as owed (#5433 PR 4; Email Retry Lifecycle). Post-commit
(outside the tx, per `booking-events.ts` — an in-tx narrative INSERT failure
would abort the whole transaction and block the cancel) the `CANCELLED` booking
event is recorded, the member gets a **dedicated** guest-portion-cancelled email
(`split-guest-portion-cancelled`: nothing was ever charged, their own booking is
untouched — and it only promises "remains confirmed" when the parent is genuinely
settled), and admins get ONE **dedicated** terminal notice
(`sendAdminSplitSettlementCancelledAlert` / the `admin-split-settlement-cancelled`
template — its own registry entry, so an override or mute of the recurring
`admin-split-settlement-unpaid` alert cannot rewrite or suppress it). The recurring
alert itself now fires on a capped cadence (hold-extension windows 1, 2, 3, then
every 7th) and the terminal cancel ends that series. A **PAID child is never reached** (it is
not `PENDING`); the **parent is never touched**; and there is **no Xero void** —
an unsettled child never had an invoice. A split child that DOES have a saved
card is still auto-charged at its hold deadline as before (that path settles it,
so the terminal cancel is only for the no-card link path). The child otherwise
stays PENDING and holds no capacity throughout; if the lodge fills first, the
capacity re-check bumps it and revokes its link like any other provisional child.
Paying the parent by card instead keeps the automatic saved-card settlement path
unchanged.

Terminal state at check-in for request-origin holds (#2012, the #1993 sibling).
A request-origin booking (`originBookingRequest` set, request `CONVERTED`) still
`PENDING` with no saved card once its check-in day has ended is likewise
**auto-cancelled** by the settlement cron under the same boundary and the same
per-lodge-lock + guarded `PENDING -> CANCELLED` CAS discipline (count 0 => a
`/pay` settlement won — `already_processed`, zero side effects). The structural
difference from the split child: a request booking **holds real capacity**, so
the in-transaction bed reconcile genuinely RELEASES beds (mirroring the `bumped`
path), promo redemptions are cleaned up, and the post-commit waitlist wake has
real freed capacity to offer. The `CONVERTED` request row is deliberately left
as the historical record — the booking's CANCELLED status is the capacity source
of truth (a CONVERTED request is not declinable, so the decline flow cannot and
does not run here). The cancel's transaction records the two notices below as
owed, as its last write (#5433 PR 4; Email Retry Lifecycle). Post-commit the
requester gets a **dedicated** `booking-request-payment-expired` email (no payment link — it is dead past
check-in; the path back is a new request) and admins get ONE dedicated
`admin-booking-request-hold-cancelled` notice with its own registry entry
(independently mutable/overridable from the recurring hold alert). The recurring
request-hold alert now follows the same capped cadence (extension windows 1, 2,
3, then every 7th), and the terminal cancel ends the series. A booking whose
parent request path acquired a saved card still auto-charges as before; `$0`
request bookings still auto-confirm.

Lodge check-in gate (F27 / #1372 + #1422) — status-preserving. A booking that
carries a pending admin review (`requiresAdminReview` true and
`adminReviewStatus = PENDING`) is BLOCKED from lodge check-in, but the block
never changes the booking's status. The canonical case is a paid booking edited
so that a child has a night with no adult (`INV-HOST-054`): it stays PAID (captured-money
invariant, #1100) yet cannot arrive until an admin clears the review, or an adult who
was invited agrees to come and leaves no night uncovered (`INV-HOST-059`). The block
is reason-agnostic (#1422): any pending admin review gates check-in — today
adult-supervision is the only such reason, but a future review type inherits the
gate automatically. Enforcement is a single shared where-fragment
(`checkinNotBlockedByPendingReviewFilter` in `src/lib/booking-review.ts`) applied
to the arrive/depart and roster generate/confirm queries — since #2622 the roster
side is one shared query (`getOperationalRosterGuestsForDate` in
`src/lib/roster-eligibility.ts`) rather than a copy per surface, so the admin
roster and the hut-leader wizard cannot drift on who is blocked — so a blocked
booking's guest resolves to null server-side (arrive returns 404, roster-confirm 400) — the
block is safe because every lodge query already restricts to the operational
stay statuses (PAID/COMPLETED), so no parked `AWAITING_REVIEW` booking is
over-blocked. The lodge guest list (the check-in roster staff read on the kiosk)
INCLUDES the blocked booking but flags it "Blocked from Check-In — see Booking
Officer" and disables its arrival toggle — shown, not hidden, yet still
un-arrivable server-side (defense in depth). The check-in reminder cron skips
blocked bookings, and the review-required admin alert fires on its own
notification preference so muting routine new-booking alerts does not silence it.

To verify in later review: exact terminal transitions, non-member hold expiry,
school group `CONFIRMED` semantics, and payment-failure back paths.

Organiser-pays group children add one cron-driven back path: the
`group-settlement-reaper` reverts CONFIRMED-unpaid children to
`PAYMENT_PENDING` when the settlement expires, and cancels those reverted
children (`PAYMENT_PENDING -> CANCELLED`, #1094) if the settlement is still
FAILED after a second full window. A settlement retry always wins, and a joiner
whose own booking has not sat a full window is left for a later run (ALP-1144).
So is one whose own review waits for an officer, until the day after their
check-in (ALP-1350): then a review nobody answered no longer keeps the place, and
the `CANCELLED` event says so. In a `REFUNDED` group that wait ends the day after the
group's check-in if that is sooner, and the joiner is then kept and the treasurer
told, as below. The bed is given back all the same.
Saving a joiner's booking without moving them on, such as a new arrival time or a
dearer edit, restarts neither wait (ALP-1164). Four things do without changing
their status. Three count while they wait for payment: an officer approving them, an
officer placing a capacity hold for them, and an edit that closes their open review
because the party has an adult again (ALP-1350). The fourth is an edit that first
charges for a free place, held or waited for (behind an expired settlement, a held
bed then has the two hours of a new claim). Releasing the hold does not. A
press given back the outstanding card payment puts the first of the two waits, the
release of the beds, off by at most two hours. A `REFUNDED`
settlement expires the same way and stays `REFUNDED` (ALP-1126); so do children
confirmed with no settlement recorded, which are reverted but, with no
settlement to time a second window from, not cancelled. Once check-in day has
passed, neither of those two is reverted or cancelled: the group is kept and the
treasurer told once (`INV-PAY-016`). Stuck States' stale group settlements are
the groups this clean-up still has something to do for (ALP-1144,
`src/lib/stuck-state-group-settlements.ts`), with a settlement or without one. A
group kept past its check-in day stays there while its joiners hold beds, until it
is paid, they are cancelled, or its check-out passes; one whose beds were released
before it arrived is not in that count. A settle that could not
start a payment, card or bank transfer, reverts the children it had just
confirmed itself (`INV-PAY-032`).

The same cron also resumes an organiser-cancel group cleanup interrupted by a
crash (#1236). Cancelling the organiser booking is single-flight, so a
re-invoked cancel 409s and never re-enters the joiner cleanup. Group cleanup now
persists `GroupBooking.CANCELLED` first under the settlement lock as its durable
settlement fence, then performs provider work outside the transaction; a third
reaper phase therefore re-drives any ORGANISER_PAYS group under a `CANCELLED`
organiser booking that still has active organiser-settled children after the
short grace (regardless of the already-fenced group status). This includes
`AWAITING_REVIEW`: cancellation releases the beds, ends the wait without an
officer decision (`INV-MOD-057`) and emails the joiner. The re-drive is
idempotent because the first run persists the per-child refund plan
(`{childId: cents}`) on the settlement **before** the Stripe refund and
**before** the settlement flips to `REFUNDED`/`PARTIALLY_REFUNDED`: a re-drive
reconstructs that plan verbatim (never recomputes — a >24h re-drive can land in
a different cancellation tier) and applies the per-child `refundedAmountCents`
mirror, and the `SUCCEEDED` guard plus the Stripe idempotency key fire the
refund at most once. Each child's Xero refund credit-note outbox row is enqueued
**inside the same transaction** as that child's cancel + refund mirror
(#1257/#1377), so a crash can never leave a `CANCELLED` child with its mirror
written but no credit-note operation queued — durable for every source,
including Internet-Banking children the #1354 self-heal cannot recover. Only the
outbox worker kick stays best-effort and post-commit.

Since #3653 (`INV-PAY-114`) that single-refund plan is the path for a plan frozen
before #3653 and for an Internet Banking settlement only. A card settlement
freezes `{ perChildRefunds }` instead, with one `organiser_child_refund_*`
recovery operation per paid child (`PENDING -> PROCESSING -> SUCCEEDED`, or
`FAILED` and retried, alerting on exhaustion). Each operation is one Stripe
refund against the combined intent; its child's refund row, mirror, Xero note,
the settlement's `SUCCEEDED -> PARTIALLY_REFUNDED -> REFUNDED` move and the
operation's close commit together, after Stripe answered. A joiner's reduction,
a joiner's own cancellation and, since #3956, an approved refund appeal on the
joiner's booking (`INV-PAY-123`, keyed `organiser_card_appeal_refund_*` by the
request) use the same operation, so a live group's settlement can now read
`PARTIALLY_REFUNDED` - still paid (`organiserHasPaidSettlement`), and the
organiser is not asked to pay again. A
refund Stripe failed after it was recorded - `pending`, read back by the
payments cron, or at any status, reported by the refund-failed webhook
(ALP-889) - moves its refund row to `failed` and the settlement back to the
status the remaining refunds imply
(`REFUNDED`/`PARTIALLY_REFUNDED -> PARTIALLY_REFUNDED`/`SUCCEEDED`). Its
operation moves only when the refund carries that operation's key and the
operation is recorded as made; a failed refund that names no debt moves none:

- **The first late failure** moves it `SUCCEEDED -> PENDING`: owed again with a
  fresh retry budget, first due once Stripe's 24-hour idempotency window on its
  key has passed (a retry inside it is answered with the failed refund),
  alerting on exhaustion. Its allocation is marked as reopened.
- **A late failure of an operation already reopened** moves it
  `SUCCEEDED -> FAILED`, dead at once with the finance alert
  (`markPaymentRecoveryOperationFailed`, `INV-PAY-056`), and is never reopened
  again: a card that keeps failing refunds late reaches Stuck States,
  where an officer uses "Try the card again" or "Paid another way". "Try the
  card again" keeps the mark, so its next late failure is dead at once too.
- **An operation closed "Paid another way"** stays `SUCCEEDED`
  (`INV-PAY-142`): the bank transfer paid it, so only the refund row and
  settlement move.

A refusal the webhook reports before the refund's own row is written is
recorded refused, at the status Stripe reported, against the operation's payment and moves nothing else; the
executor's record of Stripe's replayed first answer then finds the row refused
and leaves the operation owed, spending that attempt. It always ends dead:
every retry inside Stripe's 24-hour key window is answered with the same cached
first answer, finds the row refused and fails, so the retry delays (5, 15, 60
and 240 minutes, five attempts) run out about 5 hours 20 minutes after the
first, with the finance alert. Money stays right throughout. The officer's "Try
the card again" then waits out the key window before its next attempt
(`organiserChildRearmAt`).

Internet Banking settlement initiation writes `GroupBookingSettlement.PENDING`
and its Xero invoice outbox operation in the same transaction. The worker checks
the group fence under `lock(1)` before calling Xero. If cancellation is already
durable it completes without creating an invoice; if cancellation commits while
`createInvoices` is in flight, the worker persists the returned Xero identity,
voids it under a stable idempotency key, suppresses invoice email, and leaves a
failed compensation retryable through the same outbox row.

Before writing either, initiation asks Stripe about any card payment the
settlement holds (`INV-PAY-181`): one still processing refuses the request; one
that succeeded settles the group by card, or is left to the webhook's refund
when it no longer matches the bill; and only an unpaid, cancelled or refunded
one is replaced by the invoice. A card settle asks the same before it starts
another payment. A payment Stripe shows refunded in full moves the settlement to
`REFUNDED` instead of `SUCCEEDED` when its webhook arrives, so the group still
owes, and the admins are alerted by the delivery that recorded it. A card settle
whose group total changed before its payment was attached leaves the settlement
`PENDING` on that payment, and that request gives no means to pay it. If an
earlier press of the same attempt already did, and it is paid at the wrong total,
the webhook refunds it, unless asking the group again just before the refund
settles it. The next settle reuses that payment if the total matches
it again, and otherwise replaces it. A bank-transfer settle whose total changed
before its invoice was queued writes nothing and refuses (ALP-1126).

A transient Stripe failure during that settlement refund no longer abandons it
(#1351, owner-decided durable auto-retry). A recovery operation is persisted
**before** the inline refund (closed on the happy path) and the frozen plan is
kept, never nulled: the payment-recovery cron replays the refund under the
same `group_cancel_refund_<settlementId>` Stripe key — so an ambiguous failure
where Stripe actually refunded is replayed, not repeated — flips the
settlement, applies the per-child `refundedAmountCents` mirrors idempotently
(only to already-`CANCELLED` plan children whose mirror is still zero; ACTIVE
children stay owned by the reaper resume path), and enqueues the per-child
Xero credit notes. Admins are alerted only when the retries exhaust, and the
stuck-state dashboard flags any `SUCCEEDED` card settlement under a `CANCELLED`
group whose refund plan has not executed (`settlementCardRefundStillToMake`).
An Internet Banking settlement stores a plan too but stays `SUCCEEDED` with no
card refund to make, so it is never flagged (#5993).

Booking quote and create paths reject a linked member who is already present on
another live booking for any requested lodge night. The guard covers draft,
pending, confirmed/paid/completed, waitlist, offered, and admin-review bookings,
but does not change capacity-holding status rules. A member can open their own
conflicting booking, and a linked guest can remove only themselves from another
future booking when they are not the last guest.

Cancelling a paid booking is single-flight (#1160). The refund plan is frozen
from a re-read taken under the global booking advisory lock, and the status
flips to `CANCELLED` atomically with the credit-path ledger writes (refund
allocation + cancellation credit) — or, on the card path, with the durable
refund-recovery operation carrying the per-transaction allocation frozen from
that same locked read (#1349) — inside that same transaction. A concurrent
cancel or a retry that loses the claim re-reads the already-cancelled booking
and returns HTTP 409 without moving any money — no description-string
idempotency guard is needed because the claim itself guarantees the credit
writers run exactly once. Stripe/Xero work runs only after the claim commits.
Because the card-refund debt is persisted *before* the inline Stripe call, a
process death anywhere between the claim commit and the refund leaves a
`PENDING` recovery operation the payment-recovery cron replays — not a
silently lost refund (the pre-#1349 catch-only enqueue recorded the debt only
if the refund *threw*). The inline refund executes the operation's frozen
slices and marks it `SUCCEEDED` on completion; inline and cron therefore mint
identical `booking_cancel_refund_<bookingId>` Stripe idempotency keys **and send
a byte-identical request body** (#1494) — both build the refund metadata from
the shared `buildBookingCancellationRefundMetadata` helper
(`{ bookingId, reason: "cancellation" }`, deliberately carrying no
per-cancellation value the cron cannot reconstruct from the persisted
operation), so a Stripe-succeeded-but-unrecorded refund (or a cron tick racing
the inline call) is replayed by Stripe, never repeated and never rejected as an
`idempotency_error` for a reused key with mismatched parameters. The
`REFUNDED` booking event commits with whichever close moves that operation to
`SUCCEEDED` - the inline refund's, or the cron's when the inline refund threw,
was refused or made only some slices - in the close's own transaction, dated by
it and for the frozen plan's total, so it is written once and never for a
refund still owed (#4145, `INV-PAY-134`). A "Paid another way" close records
only what the row's slices took from the refunds recorded on the payment, as
that event dated by the latest of them as Stripe made it - never before the
cancel - and marked as that close's (none made, none written). The page tells
each part from where it is recorded: the card's from that marked event (with
none - a cancel made before #4145 - from what the row's slices took from the
payment's recorded refunds, by the rule the close used,
`cardRefundMadeForOperation`, undated), what the record says was paid back,
and as closed by the club only what the record left unpaid
(`paidAnotherWayUnpaidCents`). A part the payment no longer held when it
closed is none of these and is not said. A refund the close recorded that
Stripe later fails, owed again on a row of its own
(`card_refund_failed_later_<refund>`, #4104), is said by that row - made again
(dated by its close), on its way, stalled (the club follows it up) or paid
another way, said with the cancel's own paid-another-way close as one total -
and taken off the part it was in, the rest keeping its date; a retry that
fails too is said by the row owing it (#4166). Which row made the refund is
what the failed-later writer recorded on that row (`madeByOperationId`: by
metadata, and among several failed-later rows, which all send the same, by the
slice it fills); a row raised before #4166 is matched by amount. A paid-another-way close's refund is told only if Stripe made it by
that close, and dated only if recorded by it. The undated part
follows the refunds as recorded now, within what the record's paid-back and
unpaid figures leave of the refund due. A cancel made before #4145 wrote its event up front,
whatever became of the refund, so a later close writes no second one; the
booking page reads an open or paid-another-way row ahead of that event.
Stated limit, the deploy boundary, both ways and history only while both
colours serve: an old image's cancel writes its up-front event even after a
new runner closed the row and recorded one (two events), and an old image's
runner closes a new cancel's row with no event (none). An edit financial
review's credit or refund landing after the cancel is never read as the
cancellation's settlement. An outstanding additional
PaymentIntent is retired durably (#1350): the claim transaction persists a
`CANCEL_PAYMENT_INTENT` recovery operation alongside the FAILED flip, the
Phase-2 inline Stripe cancel stays best-effort (logged, never allowed to
abort the committed claim), and the recovery cron finishes the job — a
still-cancellable intent is cancelled, while one Stripe already captured is
handed off to a full refund. A capture that races the webhook is caught
twice over: the `payment_intent.succeeded` superseded-intent hook routes
intents with a cancellation-recovery row straight to refund recovery, and the
`modification_additional` handler status-guards CANCELLED bookings — the
capture is recorded truthfully, refunded in full under the idempotent
`late_cancel_refund_<bookingId>_<intentId>` key, alerted to admins, and the
supplementary Xero invoice is never released (a race that already released it
gets a delta-capped corrective refund credit note instead). As a backstop
detector, the admin stuck-state dashboard flags recent `CANCELLED` bookings
whose captured payment shows no recorded refund, no recovery operation, and
no cancellation narrative event — the crash-window signature that previously
fired nothing.

Cancelling a no-payment booking (`WAITLISTED`, `WAITLIST_OFFERED`,
`AWAITING_REVIEW`) is likewise status-guarded claim-first under the SAME global
booking advisory lock (#1311). This path takes no Stripe/Xero call, so the only
hazard is a state clobber, not a double money-move: a held `AWAITING_REVIEW`
booking can be converted to `PENDING` by a concurrent officer approval
(`approveBookingRequest`), which holds that lock and re-writes the held booking
by id only. The cancel therefore takes
the same lock, re-reads the status under it, and flips to `CANCELLED` only while
the status is still one of the three no-payment states; if a concurrent approval
(or another cancel) has moved it out of that set the loser returns HTTP 409 and
runs no side effects (no status flip, pointer detach, bed reconcile, audit,
email, or waitlist re-process), so a just-converted booking is never clobbered
back to `CANCELLED`. Requester acceptance (#3415) keeps the hold
`AWAITING_REVIEW`; the same under-lock re-read refuses a hold whose request is
`ACCEPTED`.

The linked provisional-child sweep triggered by a successful parent cancel is
also claim-first (#1881 residual). A pre-lock `PENDING` child is only a
candidate: cancellation takes global `lock(1)`, then that child's per-lodge
capacity lock, re-reads it, and conditionally claims `PENDING -> CANCELLED`.
The hold-resolution cron shares the per-lodge lock. If it has already confirmed
or charged the child, cancellation loses the claim and emits no stale bed,
credit, payment-link, audit, event, email, promo, or waitlist side effect.

That under-lock re-guard catches an accept committing AFTER the cancel's
under-lock read, but the cancel *dispatches its branch* from an earlier OUTER,
un-locked read. So the two callers that exist to release a held request — the
admin **Release hold** route and the decline path — pass a `requireRequestHold`
flag: if that outer read already shows the hold has left `AWAITING_REVIEW` (e.g.
a concurrent officer approval converted it to `PENDING`), the cancel refuses with
HTTP 409 and takes no side effect, rather than dispatching into the generic
`PENDING` cancel branch and cancelling the just-converted booking / revoking its
brand-new payment links (#1406). The two guards close the race together: the flag
covers a conversion that commits before the outer read, the under-lock re-read
covers one that commits after it. Callers cancelling a genuine member-created `PENDING`
booking (member self-cancel, account-deletion cleanup) never set the flag and
are unaffected.

Every cancel path restores previously applied account credit (#1547) — all
`cancelBooking` branches plus the Internet-Banking hold-expiry release
(`internet-banking-payment-cron.ts`), the one automatic cancel outside
`cancelBooking`. A member can apply account credit to a booking (a negative
`BOOKING_APPLIED` ledger row); if the booking is then cancelled that row MUST
be reversed or the credit is silently lost. The paid path restores the applied slice at the
cancellation tier (#1164). The never-captured / no-refund path
(`PAYMENT_PENDING`/`CONFIRMED`/`PAID` with no paid-path payment) and the
`PENDING` and no-payment paths restore it at **100%** — nothing was captured, so
no cancellation-policy tiering applies (the same capacity-failure system-void
precedent). To make that restore exactly-once, the never-captured branch and the
generic `PENDING` branch are now themselves status-guarded claim-first under the
same booking advisory lock (previously the `PENDING` branch was unlocked with no
status re-guard); `restoreCreditFromBooking` carries no internal replay guard, so
each branch's atomic status flip is its only idempotency guarantee. A CANCELLED
booking may legitimately hold consumed credit with no restore row ONLY when its
payment captured money (0%-tier paid cancels write no restore row; held-as-credit
refunds keep the applied rows) or settled without cash (the fully-credit-covered
$0 SUCCEEDED payment, whose cancel takes the paid path and may tier the restore
to 0). The daily credit-reconciliation cron alerts
(alert-only, no auto-heal — a post-fix hit is a new regression) on any CANCELLED
booking still holding orphaned applied credit, Stuck States lists each one
(`INV-PAY-166`), and `scripts/backfill-orphaned-applied-credits.ts` heals
pre-fix orphans.

### BookingEvent Scope

`BookingEvent` is a durable narrative fact store, not the complete transition
ledger. It stores the facts needed to explain member/admin-visible events such
as creation, payment, bumping, cancellation, refund, and credit outcomes after
AuditLog retention pruning.

Transitions that do not need a narrative fact remain durable through their
own state fields or operational ledgers. For example, waitlist offers and
expiries use booking waitlist fields plus waitlist/audit records, admin review
and force-confirm actions use booking status/admin review fields plus AuditLog,
scheduled completion uses booking status plus CronJobRun, and money/provider
work uses payment, transaction, refund, recovery, and Xero outbox ledgers.

Admin force-confirm records are written in the same transaction as the booking
status change. Explicit overbook overrides use the
`waitlist.force_confirmed_overbook` action with critical severity, preserved
retention, overbooked date-only nights, and an admin waitlist completion report
linking directly to the filtered audit record.

The admin `PAYMENT_PENDING -> WAITLISTED` repair (#2649) is recorded the same
way: `waitlist.returned_to_waitlist`, `booking` category, written with the
booking status change in one transaction, and carrying the id of the
`waitlist.confirm_offer_release_failed` row it resolves so the strand and its
repair link in both directions. It is offered only where that row exists and is
unresolved — the booking's own columns retain no waitlist provenance, and the
free / `PAYMENT_PENDING` / no-payment-record shape is reached by several
ordinary paths that were never on a waitlist. Of the four conditions, the two
scalar ones (`status: PAYMENT_PENDING` and `finalPriceCents: 0`) are re-asserted
inside the guarded `updateMany`; the absence of a `Payment` row and the strand
report are read under the same two locks immediately above it.

## Booking Modification Lifecycle

Known change request statuses: `REQUESTED`, `APPROVED`, `REJECTED`, and — for a
`POLICY_EXCEPTION`-kind request only — `CANCELLED` and `SUPERSEDED` (#2365) plus
`EXPIRED` (#2553, written by the hold-reaper cron). This sentence is the status
census: a narrowed type or filter list copied from it must carry all six.

```text
member/admin starts edit -> quoted delta -> local booking mutation
positive delta -> additional payment or supplementary Xero invoice
  (the Booking Modified email names it by one rule: a card ask as a card
  payment even while its failed mint waits for retry, an Internet Banking
  booking's invoice as Internet Banking - #4052)
  (minted after the edit's commit; a booking CANCELLED or BUMPED by then is
  asked nothing, and an ask a cancel landing mid-mint could not see is retired
  FAILED by the minter - the door's, the recovery runner's or a currency
  re-issue's - #4316, INV-ADDPAY-044)
uncollected additional payment -> reminder at +`additionalPaymentReminderDays` (default 3), reminder 2 days before
  check-in, admin re-send on demand; stops at check-out (never auto-cancelled);
  a credit-release request is instead reminded weekly, four times after the request, past check-out,
  and so is a request an edit merged into once the stay has ended (INV-ADDPAY-048)
uncollected review-raised request -> WITHDRAWN by a finance officer (#3528)
negative delta -> first cancels or shrinks an unpaid price ask (#3954), then
  Stripe refund or source-linked member credit for what is left
admin review path -> REQUESTED -> APPROVED or REJECTED
edit read no primary invoice link (#3980, INV-PAY-136)
  -> claims the payment row: updateMany where {id, xeroInvoiceId: null}
     count 1 -> commits, history row marked settledAgainstPrimaryInvoice
     count 0 -> 409 "please try again", nothing applied; the retry reads the
       link and adjusts the invoice
```

**Withdrawal (#3528, `INV-ADDPAY-040`).** A request a completed financial review
raised can be taken back while it is unpaid. The transition is ordered so a
crash between its two halves converges on a retry rather than leaving a payable
intent behind a zeroed booking:

```text
officer withdraws
     not review-raised, or carries a superseded price ask -> refused (edit the booking)
     already paid -> refused (that is a refund)
     a live CREATE_ADDITIONAL_PAYMENT_INTENT recovery -> refused (try once it has minted or died)
  -> Stripe cancel FIRST, outside any lock (no-op if already cancelled)
     succeeded at the provider -> refused: that is a refund, nothing changes
     processing / not cancellable -> refused, nothing changes
  -> under pg_advisory_xact_lock(1):
       Payment.additional* zeroed behind a fence on the exact values retired
         (count 0 -> 409, whole transaction rolls back)
       ADDITIONAL row -> FAILED + withdrawnAt (the durable fact; never deleted)
       WAITING_PAYMENT supplementary invoice on that intent -> CANCELLED
  -> booking.additionalPayment.withdrawn audit row; the review task stays COMPLETED
later payment_intent.canceled webhook -> reconcile reads PAST the stamped row -> still nothing owed
```

**One ask at a time, sized to the whole outstanding balance (#3340).** A booking
edit raises ONE ask, so minting a replacement ADDITIONAL PaymentIntent queues
every other outstanding one on that payment for cancellation. That makes the new
ask the ONLY figure anybody will ever collect, and sizing it on this edit's own
delta therefore deleted the unpaid balance of the ask it replaced — two
consecutive +$70 edits on a $130 paid booking asked $70 and lost $70, silently
and permanently ([INV-PAY-047]). The ask is the edit's net PLUS the unpaid
balance of the ask it supersedes.

```text
a failed mint's replay, before it mints (#4015 review, outside any transaction)
  -> reads Stripe for the live ask it would carry and supersede (bounded read;
       a timeout is an ordinary retry)
       requires_action: the member is on their bank's 3D Secure page (#4755,
       `isAwaitingMemberAuthentication`)
         -> WAIT: nothing minted or cancelled, the attempt handed back, checked
            again every 15 minutes; the recovery row records that intent and
            when the replay first saw its challenge
         -> the member finishes: the arms below apply (a capture is waited on,
            then carried none of); the bank declines: carried at once
         -> still requires_action 1 hour after that first sighting of the SAME
            intent: abandoned, carried and superseded as below (never the
            7-day stop); a sighting of another intent starts a fresh hour
       unpaid by `staleIntentAction` (requires_payment_method,
       requires_confirmation), cancelled or unknown to Stripe
         -> carried and superseded; a recorded sighting is cleared first
       succeeded, processing, requires_capture or an unrecognised status
         -> WAIT: nothing minted or cancelled, the attempt handed back, checked
            again on the longest retry interval; once the webhook lands it
            carries none of that ask
         -> still so 7 days (CARRIED_ASK_PAYMENT_WAIT_MAX_MS) after the LATER of
            when Stripe began taking that payment (its charge, else the intent's
            creation) and when the recovery was queued - so a recovery that aged
            on its own still waits for a payment that has just begun
            -> FAILED for good at once, officers alerted ("stopped", not an
               attempt count) to check that request in Stripe, record it, and
               collect this change by hand
       a confirmation landing after that read -> the superseded-capture refund below
edit raises an ask -> mint the replacement intent
  -> enqueue CANCEL_PAYMENT_INTENT for every other live or declined (#4422) ADDITIONAL intent
  -> cancel it SYNCHRONOUSLY, best-effort, BEFORE the new client secret returns
       still cancellable -> transaction FAILED, operation SUCCEEDED
       Stripe already captured it -> handed off to REFUND_SUPERSEDED_PAYMENT
       provider failure -> the queued operation stands; the recovery cron finishes
  -> each superseded ask's WAITING_PAYMENT supplementary invoice, a declined
       ask's included, re-pointed at the replacing intent (#3403, INV-PAY-140)
  -> the member's card sees only the replacing intent
REFUND_SUPERSEDED_PAYMENT refunds
  -> reconcile aggregates, THEN, once per recovery row and before its close
     (#4690): one audit row + one REFUNDED BookingEvent (discriminated, so the
     cancellation narrative never reads it as a settlement) + ONE member email
     (superseded-payment-refunded, naming the corrected amount owing; recorded
     for the email retry worker) + ONE admin alert
     (admin-superseded-payment-refund)
```

**A reduction retires the unpaid ask before it refunds (#3954, [INV-PAY-120]).**
A price reduction on a booking still owing an unpaid price ask is set against
that ask first, on a card-paid or a credit-paid ($0) booking alike. Only what is
left is refunded, credited or given back, by the policy tier.

```text
reduction edit, under the door's locks
  read the unpaid ask ONCE; the options, the save (and the quote) use that read
  no unpaid price ask -> settles as before
  unpaid ask = the rows' live ask (a chain holding a review-raised request -> none)
             + each ask whose mint FAILED and whose CREATE_ADDITIONAL_PAYMENT_INTENT
               recovery will still run, sized as its replay would size it
               ("retry nets it off", 9 Oct 2026); one whose own row exists
               (`findOwnRecoveryRow`: its recorded intent, or a row stamped
               with its edit, withdrawn or not) -> already settled. A later ask
               never settles one (#4015): it was sized off a Payment that never
               showed the failed mint, so the replay carries it and supersedes it
       a waiting recovery with only a frozen figure (no edit to re-derive from)
               -> cannot be sized: the reduction sets nothing against any ask
               and settles as before. Only its replay still reads a later ask
               as having overtaken it (#3340)
       an officer's review-charge recovery -> left exactly as set (decision B)
  -> offset = min(reduction, unpaid ask)
  -> every unpaid ADDITIONAL row since the last paid one -> FAILED + withdrawnAt
       a row captured since the read -> 409, the whole edit rolls back
  -> each waiting recovery FIRST -> SUCCEEDED (closed unminted), fenced on the
       exact status, attempts and processingStartedAt read; a deadlock -> 409
       claimed under two minutes ago -> 409 "try again in a moment"
       claimed since the read -> 409, the edit rolls back
       its retry later -> nothing to claim; a stalled runner writes nothing,
         and the intent it minted, once no row or recovery names it, is
         cancelled at Stripe (`abandoned`, best-effort, after its claim hold's
         transaction ended; logged as `reissued-ask.abandoned-intent-cleanup`;
         #4631), as it is when a stale reclaim's runner closed the recovery
         SUCCEEDED with another intent or none (#4652), or failed it for good
         (#4693); a recovery reset, PENDING, FAILED with a retry left or still
         claimed (even by a runner that already wrote another intent), or an
         intent it adopted by matching (#4036), keeps it
       a claim hold that THREW (sizing moved under its locks, or a write
         failed) -> rolled back, nothing written; the same proof, then the
         error reaches the retry: a row still its own keeps the intent,
         logged `left-open` (an adopted one `adopted`) (#4676)
       the row ENDS later -> its close-time sweep (#4693): a later attempt's
         close (not the row's first), the edit that netted it off or folded
         it in (after commit and after its own mint, from its history; rows a
         runner had claimed - a re-issue's row still naming its door's key
         whatever its attempts, as its door may have minted under it), or the
         failure that ends it for good lists the recent intents
         carrying the row's own marker - a release's `creditReleaseId`, a
         re-issue's `reissuedAskKey`, or the `askRecoveryId` the runner
         stamps on its own ordinary intent after minting - and cancels each
         the row does not name by the same proof and owner check; a bounded
         scan that stops early (`complete: false`) settles only what it read
         and logs `sweep-incomplete`; each Stripe request is bounded (5s, no
         retries), and a cancel another settle won is logged
         `already-cancelled`. Never swept: an unmarked intent (the door's own,
         never handed to the runner, or one minted before #4693), an adopted
         one, and a review charge's (it can be re-armed). A refused replay
         never adopts an intent stamped for another row
       a stalled runner's close -> fenced on its own claim (PROCESSING,
         attempts, claim time), so it never closes a row a reclaiming runner
         holds; that runner's ask is written (#4675)
  -> enqueue CANCEL_PAYMENT_INTENT for each retired intent (same transaction)
  -> WAITING_PAYMENT supplementary invoices on it, or on a closed recovery's
       edit -> read for what they bill, then CANCELLED
       (ADDITIONAL_ASK_RETIRED_BY_REDUCTION)
  -> reconcile: the Payment mirror reads past the stamped rows
  -> what is left of the reduction -> policy-tiered refund / credit / give-back
  -> ask left over -> PENDING CREATE_ADDITIONAL_PAYMENT_INTENT for it, under an
       edit-scoped Stripe key, claimable after a one-minute grace
  -> offset beyond the retired asks' invoices, which evidence shows the primary
       invoice billed -> PENDING scoped invoice-correction CREDIT_NOTE against it,
       keyed on this edit (10 Oct 2026), raised after the edit's own note; the
       repair pass verifies or queues it. Not established -> recorded, reported
       for a person, no note
after commit, the minter
  -> runs each retired intent's cancellation now
       Stripe already captured it -> REFUND_SUPERSEDED_PAYMENT, in full
  -> ask left over -> mint under the recovery's key, and complete that recovery
       in one transaction with the row (recovery moved meanwhile -> writes nothing;
       the runner, or a later reduction, owns it) -> queue its own supplementary
       invoice, WAITING_PAYMENT on the intent (decision A)
       the recovery ended SUCCEEDED without this intent (a later reduction
         netted it off, an increase folded it in, or the runner wrote another
         intent under an amount-suffixed key), or is still PROCESSING but
         already repointed at another intent, and no row or recovery names it
         -> that intent cancelled at Stripe (`abandoned`, best-effort, after
         commit; logged as `reissued-ask.abandoned-intent-cleanup`; #4052); a
         runner claim still naming the key, or one that wrote this same
         intent, keeps it
  -> the new intent's row re-read before its invoice and secret: retired only
       when withdrawn, or FAILED with a queued Stripe cancellation, the
       supersede stamp, or Stripe reporting the intent cancelled or gone; a
       declined card (FAILED alone, still open at Stripe) is payable (#4052)
later increase while a re-issue or increase retry still waits -> folds it in:
  one ask for both, the waiting recovery closed under the same fence, the fold
  recorded on history (its replay asks again; each folded invoice waits on the
  increase's intent once minted). The folding ask is durable from commit (#4744).
  A claim under two minutes returns 409 even after its row is written; an older
  claim whose row exists keeps its invoice completion and its row is carried.
  A stalled runner's unwritten intent is cancelled as a net-off's is (#4631).
  Nested invoice totals are split by billing edit before a reduction counts
  parked invoices, so a partially queued fold neither loses nor repeats money.
chase -> reads the mirror: a cancelled ask stops, a re-issued one is chased at its new amount
```

Before #3340 the cancellation was only enqueued, so the retired intent stayed
confirmable until the five-minute cron reached it (measured at 4m05s), and the
refund that followed a capture inside that window wrote nothing at all — Stripe's
own receipt was the entire notice.

**Locked-period requests on a finished stay (#3750).** Approving a
`LOCKED_PERIOD` request whose booking's stay has finished (fully past, or
`COMPLETED`) EXECUTES it, in one transaction; on any other stay approval still
only acknowledges the review. A refusal at any step rolls the claim back, so the
request stays `REQUESTED` at its old `version`.

```text
LOCKED_PERIOD request, stay finished -> officer approves
  -> pg_advisory_xact_lock(1) -> lodge capacity lock -> fresh-role reauthorisation
  -> re-read: REQUESTED, LOCKED_PERIOD, expected version   (else claim lost, no effect)
  -> drift: booking dates + guest set still the request's original, and each guest's
       nights where the request stored them, night rows included (#4030, #4088)   (else stays REQUESTED)
  -> request names no change: the officer's entered guests (#4030), else stays REQUESTED
       entry on a request that names a change, or nights outside the stay -> stays REQUESTED
  -> CAS claim REQUESTED -> APPROVED, version + 1   (the same statement writes any officer entry,
       and the nights each guest kept, requestedChanges.keptNights (#4157))
  -> modifyBookingBatch(finishedStayCorrection) on the same transaction
       a guest's range that only repeats their own dates keeps the nights they hold (#4157)
       figures differ from the officer's check -> refused, rolled back (#4030)
       over-capacity past night -> refused until the officer confirms (whole-lodge hold: always refused)
       a guest-night with no rate / member-night clash / a guest who cannot be booked -> refused
       dates moved on an unpaid booking whose invoice is in a Xero-locked period -> refused
       fee on a stay with nothing captured -> recorded on the payment, collected by the pay step
  -> linkedModificationId written
  -> COMMIT, then the ordinary post-commit settlement (ask, refund, Xero, email, audit)
  (a dry run of the same sequence, rolled back before COMMIT, is the officer's quote)
```

A member's request must name a structured change — dates, guests added or
removed, or a guest's nights (#4030); a note alone is refused at submit. For an
older free-text request the officer enters the guests the member described, and
the claim stores them on the request as officer-entered on the member's behalf
(`INV-REQ-011`), so a refusal after it rolls the entry back with the approval.

The booking keeps its status (a `COMPLETED` stay stays `COMPLETED`); the money
moves on the ordinary edit paths above.

**Booking-policy exception requests (#2365).** A `BookingChangeRequest` now
carries a `kind`: the original today/past-night edit is `LOCKED_PERIOD`, and a
member request to override an eligible *soft* booking-policy failure (a
minimum-stay rule or the adult-member hosting requirement — the #2363 allowlist,
never a hard limit) is `POLICY_EXCEPTION`. A policy-exception row freezes the
complete immutable proposal (`proposalSnapshot` + its SHA-256 `proposalHash`),
the structured evidence it asks an admin to allow (`frozenEvidence`, the #2363
HOLD-if-any-HOLD aggregate) plus the denormalised `aggregateCapacityMode`, a
required `memberMessage` (trimmed, <=1000 chars), and attempt/conflict metadata
(`attemptCount`, `conflictCount`, `lastConflictAt`, `lastConflictReason`). Its
lifecycle adds three terminal outcomes to the shared enum (`CANCELLED` and
`SUPERSEDED` with #2365, `EXPIRED` with #2553):

```text
POLICY_EXCEPTION request -> REQUESTED
  REQUESTED -> APPROVED   (Booking Officer allows the exact reviewed proposal;
                           atomic canonical execution — see the follow-up lane)
  REQUESTED -> REJECTED   (declined)
  REQUESTED -> CANCELLED  (member withdrew the proposal before a decision)
  REQUESTED -> SUPERSEDED (a newer proposal, or live-booking drift, replaced it)
  REQUESTED -> EXPIRED    (#2553: nobody decided it before its capacity hold's
                           deadline, so the reaper cron released the beds)
```

Every non-`REQUESTED` state is terminal (a guarded `updateMany` on
`status = REQUESTED` plus the integer `version` token enforces the single
transition, exactly the `BookingRequest.version` discipline, #1923). A held
request does NOT change its live booking; a held modification request reserves
only the incremental per-night capacity beyond the unchanged live booking. The
reservation ledger keys to a `BookingChangeRequest`, so new-booking requests (the
separate `NewBookingPolicyExceptionRequest` store) do not yet hold a provisional
reservation — their approval rechecks capacity instead — until the new-booking
hold lands with the Booking Officer approval screen (#2526).

**The provisional-reservation and atomic approve-and-execute lane is built
(#2525).** Each held request materialises its footprint as
`PolicyExceptionReservationNight` rows that the canonical capacity calculation
counts as occupancy, so a pending request cannot be oversold. The four
releasing transitions — `REJECTED`, `CANCELLED`, `SUPERSEDED`, `EXPIRED` — delete
those rows in the SAME guarded transaction that writes the status, under the
global -> per-lodge lock order: the member-owned CANCELLED and SUPERSEDED in
`booking-exception-request-service.ts`, and the officer REJECTED plus the reaper's
EXPIRED in `resolvePolicyExceptionRequestTerminal`
(`booking-exception-execution.ts`). A lost claim releases nothing.
`REQUESTED -> APPROVED` is different: it does
not "release then create". Inside ONE transaction the approval reauthorizes from
fresh DB roles, re-reads under the global -> per-lodge locks, re-checks the
proposal hash and `classifyPolicyExceptionDrift` (a disappeared reviewed rule
executes WITHOUT an override; a materially-changed or new violation keeps the
request `REQUESTED` for resubmission), rechecks capacity for a NO_HOLD aggregate
(a conflict keeps it `REQUESTED` with a recorded reason rather than failing it),
claims `REQUESTED -> APPROVED` with the `version` CAS, releases the reservation,
and invokes the now transaction-aware canonical booking service
(`createConfirmedBooking` / `modifyBookingBatch`) so the reserved beds become the
executed booking's own beds with no mark-approved-then-call-service gap. Provider
work and the member approval/rejection notice run after commit. See
`docs/CONCURRENCY_AND_LOCKING.md` -> "Provisional reservations for held
policy-exception requests".

**An abandoned hold expires (#2553).** A request nobody ever decides used to hold
its beds forever. Every request that actually reserves beds is therefore stamped
at creation with an immutable `holdExpiresAt`: the club's
`policyExceptionHoldDays` (default seven, read only then), never past the start of the first night it is
holding, and never less than 24 hours
(`POLICY_EXCEPTION_HOLD_MIN_TTL_HOURS`) so a late request still gets a real
review window. The deadline is stamped once and never rewritten, so a member's
expiry date cannot move under them. The `policy-exception-hold-reaper` cron
(`src/lib/cron-policy-exception-hold-reaper.ts`, every 3 hours in the general
cycle) then closes each past-deadline hold through
`resolvePolicyExceptionRequestTerminal` with `to: "EXPIRED"` — the SAME guarded
claim and atomic release the other three terminal outcomes use, so there is no
second release implementation to drift. Three things bound it: it only scans
`REQUESTED` + `POLICY_EXCEPTION` + `HOLD`-aggregate rows that still have live
`PolicyExceptionReservationNight` rows, so a request stranding no capacity (a
`NO_HOLD` aggregate, or a HOLD aggregate whose incremental footprint came out
empty) is never closed by a cron; the `version` CAS means a decision landing in
the same window wins and the reaper releases nothing; and a past-deadline row the
shared transition refuses outright (not a policy-exception row, or an unparsable
`proposalSnapshot`) is counted as `unresolvable` and logged at warn, because
unlike a lost claim it can never self-heal. Each expiry leaves three records: the
`EXPIRED` status the member and officer surfaces read, a
`booking-policy-exception-request.expired` audit row, and a
`policy-exception-request-expired` courtesy email to the member who raised it.
Both side effects run strictly AFTER the release commits and neither can affect
it — a failed audit write or a bounced email is logged and swallowed, so it can
never roll back a release, re-run one, or stop the reaper closing the run's other
holds. The member's one-open-request slot is freed, so a lapse never locks them
out of raising a fresh proposal.

**Member request surfaces (#2524, wired to #2525).** #2524 builds the
request-CREATION half of that flow (creation, member cancel, member supersede, the
officer queue read and the on-request notification). Integrated with #2525, that
same service now HOLDS the incremental provisional reservation for a held
modification and RELEASES it atomically on member cancel / supersede; the officer
approval + reject half is the #2525 execution engine, assembled behind the Booking
Officer approval route (#2526). Because a
`BookingChangeRequest.bookingId` is a required FK, a NEW booking has no row to
attach to, so new-booking proposals get their own dedicated store,
`NewBookingPolicyExceptionRequest`, sharing the same `BookingChangeRequestStatus`
lifecycle, the same immutable proposal/hash + frozen-evidence + `memberMessage`
discipline, and the same integer `version` claim token. A MODIFICATION request
stays on the `POLICY_EXCEPTION` `BookingChangeRequest` above. Both enforce a
**one-open-request rule race-safely at the database**: a `REQUESTED` row holds a
deterministic `openStateKey` slot (`nbpe:{memberId}:{proposalHash}` for a new
booking, `pe:{bookingId}:{memberId}` for a modification) under a NULL-distinct
unique index, and every terminal transition NULLs it — so a losing concurrent
create races into a unique violation (mapped to 409) rather than a second open
row, and a `LOCKED_PERIOD` row (which never sets the slot) is unaffected. Cancel
and supersede are the guarded single transitions above; a supersede that loses
its `REQUESTED -> SUPERSEDED` claim creates NO replacement. The Booking Officer
queue read merges both stores into one age-ordered view.

**The officer decision is wired (#2526).** The Booking Officer's queue is a
dedicated *Policy Exceptions* tab on Booking Requests, and
`PATCH /api/admin/booking-exception-requests/[id]` is the decision. Approving is
NOT a status flip: the route assembles the real #2525 hooks
(`src/lib/booking-exception-approval.ts`) and the engine claims the request AND
runs the canonical booking service in the same transaction, so the request
becomes APPROVED only if the booking was really created or really changed. Every
other outcome leaves the row exactly as it was and is reported as such — a
capacity conflict answers "still pending", never "approved". Because the engine
now takes a `PolicyExceptionRequestStore`, the SAME algorithm decides both
tables; the new-booking store's reservation release is a no-op, since a
new-booking request holds no beds while it waits.

```text
officer decision (both stores)
  approve + confirm -> executed            (booking created / change applied)
                       + followUpFailed    (committed; post-commit work threw)
                    -> claimLost           (409: the queue was stale)
                    -> notAuthorized       (403: fresh-DB roles refuse)
                    -> proposalDrift       (409: live booking or delta moved)
                    -> proposalUnreplayable(409: pre-format row; booking unmoved)
                    -> policyDrift         (409: a reviewed rule materially changed)
                    -> keptPendingCapacity (409: still REQUESTED, conflict recorded)
                    -> needsSettlementMethod (400: price drops, no refund choice)
                    -> guest refusal       (403/400: the party is not bookable)
  refuse + reason   -> REJECTED            (reservation released atomically)
```

`executed` is terminal even when `followUpFailed` is set: the transaction has
committed, so the request IS `APPROVED` and the booking IS real. Only the
post-commit phase (provider hand-offs, audit rows, the member email) failed, and
the officer is told exactly that rather than being told the request is still
pending — a "pending" answer after a commit is the one thing this state machine
must never produce.

Where the capacity recheck runs depends on whether the store's held requests
actually reserve beds (`holdsReservation`). A modification request holds an
incremental reservation, so its recheck runs AFTER the release (its own beds must
not count against it) and its conflict is recorded in a separate transaction,
because the signal that keeps it `REQUESTED` rolls the approval transaction back.
A new-booking request holds nothing, so it is rechecked BEFORE the claim and its
conflict commits in the one transaction that commits. Either way
`conflictCount` / `lastConflictAt` / `lastConflictReason` are written, which is
what lets both the officer's card and the member's own list say "the lodge is
full" rather than showing a silent `REQUESTED`.

**The member's own view of that lifecycle (#2562).** The member-facing request
area does not add a state; it PROJECTS the stored ones, and the projection is a
pure function in `src/lib/member-exception-requests.ts` shared by every member
surface, so there is only one place a status can be turned into a word. Six stored
statuses become seven member-visible ones, because `REQUESTED` splits in two:

```text
REQUESTED, no conflict recorded  -> pending
                                    ("With the Booking Officer")
REQUESTED, lastConflictAt set    -> pending-capacity-conflict
                                    ("Waiting - the lodge was full")
APPROVED                         -> approved   ("Approved and booked")
REJECTED                         -> refused    ("Not approved")
CANCELLED                        -> withdrawn  ("Withdrawn by you")
SUPERSEDED                       -> superseded ("Replaced by a newer request")
EXPIRED                          -> expired    ("Lapsed")
```

The split is the point, not a nicety: a request an officer has already tried to
apply and the lodge stopped is a materially different thing to tell somebody than
a request nobody has opened, and collapsing them reads as "nobody has looked" — a
statement the member would act on. A conflict counts as live only while the row is
still `REQUESTED`; once it is decided, withdrawn, replaced, expired or executed, an
old conflict is history and stops colouring the row. The mapping is exhaustive over
the Prisma enum (a `never` assignment), so a status added later cannot default into
a friendly word.

Two derived facts travel with each row and are deliberately NOT restatements of the
status. `capacityHeld` is read from the reservation ledger, never from
`aggregateCapacityMode` — false for every new-booking request whatever its mode
says, and false for a modification whose incremental footprint came out empty (a
pure shrink) — and `canWithdraw` / `canReplace` are derived from the very condition
the cancel and supersede services' guarded claims name (`status = REQUESTED`), so
the UI cannot offer an action the API would answer with a 409. A replacement is a
new frozen proposal reached through the wizard that built the original, not an edit
of the stored one: the officer decides the exact proposal that was frozen.

Edit-eligibility is governed by a date-window edit policy
(`getBookingEditPolicy`), whose `mode` selects what a request may change:

```text
checkIn > today                     -> "future"        (edit dates/guests freely)
checkIn <= today <= checkOut        -> "in-progress"   (extend future nights only;
                                                         check-in locked; #2029:
                                                         the whole check-out day
                                                         is still editable)
checkOut < today                    -> null            (not self-editable)

adminOverride && role === "ADMIN"   -> "admin-override" (issue #1668: date-window
                                                         locks lifted; status
                                                         eligibility + capacity
                                                         lock still enforced)
```

In `"in-progress"` mode the plan that prices the change
(`buildInProgressGuestRangePlan`) works from each guest's canonical
`BookingGuestNight` set, not from their `stayStart`/`stayEnd` envelope
(#2736, `INV-MOD-025`). A guest with a gap in their stay keeps the gap: it is
not charged, not written back as a night row and not given a bed, while an
extension still buys contiguous new nights after their last held one. The edit
also sells only the nights it creates (#2743): a night is added to an existing
guest only when the check-out actually moves, and only past the OLD check-out,
so an edit that leaves the dates alone — a guest added or removed, a promo or
member-link change — cannot add a night to anybody. (A name-only edit never
reaches this plan: it is identity-only on both routes and takes the
price-preserving echo.) The discriminator is whether a guest's held nights reach
the BOOKING'S own check-out, not whether they have gone home, so a guest who is
in the lodge tonight but leaves before the booking does gets the same gap and the
same smaller bill as one who left a week ago. Extending the check-out does still
admit every remaining guest for the nights it adds — this plan overrides
`guestStayRanges` for existing guests and the panel offers no per-guest end date
on an in-progress edit, so an API caller that sends one is ignored rather than
refused, and the officer sees the cost as one aggregate quote line for the whole
party. Because nobody is back-filled, a removal can leave `Booking.checkOut`
ahead of the last night anybody holds; that is accepted rather than guarded.
A night the edit gives back is credited at the price the member paid rather than
at today's season rate, and the per-night rows written back are each night's real
rate rather than the guest's average (#2744, `INV-MOD-025`). Since #4317 a guest
strand whose stored rows do not carry a non-negative integer price for every
night they hold, or do not sum to its stored total, is valued by
`valueStrandNights` (`INV-MOD-028`): usable rows keep their figures and the rest
of the stored total is split evenly, so what the edit credits and keeps always
adds up to what the guest was charged. The planner always prices; it has no
review branch. Its windows come from the guest's held night rows, not the stored
stay envelope (`INV-DATE-020`). The today's-rate valuation and the refund
ceiling that once stood behind it stay gone.
For an ordinary stay that runs to the booking's check-out, every number is
exactly what it was before. Bookings edited before those fixes keep the rows and
the price they were given — history is not repriced (#2745 carries the decision
about whether anything is done about them). Two edits are newly refused, both
because the booking would be left with NOBODY in the future window: a check-out
pulled back past the last night any remaining guest still holds, and a save on a
booking whose check-out is still ahead but whose guests have all finished their
stays. Both name a check-out the plan will actually accept — the suggestion is
clamped at the edit window, without which #2743's own shape would name a date
every guard rejects and the booking would be editable by no route at all. The last
money shape stated rather than fixed on this path is now fixed too (#2756): the
plan priced each guest on their own, so nights an in-progress edit newly BOUGHT
carried no group discount; it prices the whole party in one pass per window, and
a night the guest already holds is valued identically on both sides of the edit so
nothing already bought moves — see `INV-MOD-025`. The same change fixed a wider
fault behind it: every edit path built its season data without the season's `type`,
so on the DEFAULT summer-only setting no edit of any kind could qualify for the
discount, whichever planner ran. Season loading now goes through the one
`toSeasonRateData` mapper, which is a price change to ordinary edits as well —
see `INV-MOD-006`.

Because that price change reaches a club on the default setting, the club now has
a say in it (#2770). `GroupDiscountSetting.applyToEdits` decides whether a booking
edited later earns the group discount on the nights that edit newly buys, and it
governs this planner exactly as it governs the ordinary one: both
`calculateModifiedPricing` and the modify-quote route read the setting once and
hand the SAME resolved value to `buildInProgressGuestRangePlan` and to the
ordinary pricing pass, so the two branches cannot price a night differently. The
default is on, which is what every edit path already did, so no club's prices move
because the switch exists; switched off, the nights an edit buys price exactly as
they would at a club with no group discount at all, and nights a guest already
holds keep their stored price in either state — see `INV-MOD-026`.

Self-service cancellation of a **started** stay is blocked (#2029). Once
`checkIn <= todayNZ`, the member-facing cancel route
(`enforceStartedStayBlock`) refuses cancellation for a booking owner or Booking
Officer with a clear "edit to shorten your remaining nights, or contact the
club" message; a Full Admin (`sessionUserRole === "ADMIN"`) keeps full
cancellation capability, and every internal/admin cancel path (decline,
release-hold, review-reject, account-deletion) is unaffected. This restores the
invariant that a started stay is not member-cancellable — previously implicit
because the completion cron flipped a started PAID booking to the
non-cancellable COMPLETED state on day one, an implicit guard #2029's widened
PAID window removed. Leaving early is done by shrinking the remaining future
nights through the in-progress edit path (policy-retained), never an
irreversible `PAID -> CANCELLED` that releases beds with guests present.

The admin-override mode is date-only and takes one of two pricing modes:
`shift` (pure relocation, all cents frozen, night count preserved, no fee /
settlement / Stripe / Xero — a `BookingModification` of type `ADMIN_DATE_SHIFT`
with zero deltas) or `recalculate` (the standard reprice with locked-period
clamps lifted). An over-capacity override is warn-and-confirm: the first apply
raises `OverCapacityConfirmationRequiredError` (409,
`OVER_CAPACITY_CONFIRM_REQUIRED`) and only proceeds when resubmitted with
`confirmOverCapacity: true`, recording `capacityOverridden`. The same
warn-and-confirm contract covers **every admin on-behalf create** — past-dated
(#1695) and future-dated (#1767) — except a create that opted into the
waitlist fallback (which keeps the capacity-exceeded outcome so the
WAITLISTED booking is created instead); a member self-create keeps the hard
capacity block and can never overbook. (The former v1 hard block on a
non-member hold-eligible (PENDING) party was retired by #1771 — the persisted
override now lets the hold cron confirm rather than bump the overbook.) Every
override move is audited as `booking.modify.admin_override` (including the
admin's explicit member-notification choice, `notifyMember`) and linked,
best-effort, to the booking's most recent APPROVED-but-unlinked change request
that the move fulfils (date-only request whose named dates equal the applied
values).

**Persisted capacity override (#1771).** Every over-capacity admission stamps
`Booking.capacityOverriddenAt` + `capacityOverriddenByMemberId`. A later edit
keeps, renews or clears it by
[what it did about the beds](CAPACITY_MODEL.md#persisted-capacity-override-1771);
a cancel never clears it. The payment-time and
settlement capacity re-checks — `markBookingPaymentSucceeded`, payment links,
`cron-confirm-pending`, `charge-saved-method`, `switch-to-internet-banking`, the
Internet Banking invoice-paid reconcile, and group settlement — ask
`checkBedsForPayment` and, when the stamp is set or the booking holds its beds
([ALP-1288](CAPACITY_MODEL.md#may-this-booking-pay-the-one-bed-check-at-payment-alp-1288)),
settle/advance the booking to its correct terminal state (PAID / CONFIRMED / payment proceeds) instead of
cancelling+refunding, 409ing, or bumping it. Previously a *priced* overridden
booking self-destructed when payment landed over capacity; $0/credit-covered
overridden creates settled at create time and were never affected. The
DRAFT-scoped re-checks (`create-payment-intent`, `confirm-draft`) are exempt (a
DRAFT can never carry an override).

To verify: failed post-transaction refund recovery, Xero credit-note creation,
additional-payment cleanup, and bed-allocation reconciliation.

Financial history outlives its booking (`INV-MONEY-043`, #4514): the database
refuses to delete a booking that a ledger line, journal leg, credit row, group
settlement, payment or refund record names. Only a `DRAFT` is ever hard-deleted —
by its owner or an admin, or by the nightly `draft-cleanup` when it expires —
and a draft never carries money. One that did would be refused with 409
(`financial_history`), nothing written, or left out of the cron's batch and
reported; money arriving between the cron's read and its delete rolls the whole
batch back.

Cancelled-booking soft-delete is an admin cleanup state, not hard erasure. It
keeps the booking record and remains blocked by captured/refunded/credited
payment, refund, member-credit, payment-recovery, or Xero history. Internal
modification rows with positive and negative cent deltas may be soft-deleted
when those deltas net to zero and no external financial history exists. The
member-credit blocker follows the same net-zero rule (#1547, owner decision
2026-07-07): applied credit that was fully reversed (net-zero, only
`BOOKING_APPLIED`/`CANCELLATION_REFUND` rows, and no row carrying a Xero
credit-note id) no longer blocks — and the coincident `payment.creditAppliedCents`
mirror is waived with it — but an `ADMIN_ADJUSTMENT`/`BOOKING_MODIFICATION_REFUND`
row, a net-non-zero ledger, or any Xero-linked credit note still blocks, as does
any independently captured/refunded payment.

Soft-delete also reaches out to Stripe, **after** its transaction commits
(#2700, `INV-ADDPAY-057`). The blockers above count CAPTURED payment history, so
an intent that has not captured yet is exactly the state they permit — and
exactly the state that can capture a moment later, because deleting a booking
does not by itself touch Stripe. The delete therefore cancels the booking's
in-flight PaymentIntents, both the base one and the modification one, once the
booking row is durably deleted: outside the transaction so no provider round
trip is made while `pg_advisory_xact_lock(1)` is held, and never throwing, so a
Stripe outage cannot turn a completed deletion into an error the admin would
retry. The local `PaymentTransaction` is marked FAILED **only** when Stripe
confirms the cancel; `canceled: false` means the intent reached a terminal state
on its own — possibly `succeeded` — and writing FAILED there would be a lie.
A cancellation that fails is audited as
`booking.delete.payment_intent_cancel.failed` (`outcome: "failure"`) as well as
logged. This makes the race rare rather than impossible; a capture that still
lands is handled by the manual refund task lifecycle above.

## Public Booking Request Quote Lifecycle

A `BookingRequest` from the public form can be priced through one or more
`BookingRequestQuote` versions. Known quote statuses: `DRAFT`, `SENT`,
`ACCEPTED`, `CANCELLED`, `SUPERSEDED`.

```text
DRAFT -> SENT (admin sends; a SHA-256 response token is issued, time-limited; the
               beds are auto-held as an AWAITING_REVIEW booking, #1254)
SENT  -> ACCEPTED (requester accepts an option atomically with the request; the
               AWAITING_REVIEW hold stays capacity-holding until officer approval or decline)
SENT  -> CANCELLED (requester cancels; the held booking is released and heldBookingId detached)
SENT  -> SUPERSEDED (requester asks a question / requests changes, or admin issues a newer quote;
               the hold is retained across a re-quote for the same dates, but if the request
               settles in MODIFICATION_REQUESTED / QUERY_PENDING with no outstanding quote the
               quote-expiry cron auto-releases the hold once the last response window lapses, #1254)
SENT  -> SUPERSEDED (admin DECLINES the request; the outstanding quote is retired in the SAME
               transaction as the DECLINED claim so no requester action or reminder cron can act
               on it — SUPERSEDED = admin retired it, distinct from a requester-cancel CANCELLED, #1423)
SENT  -> (link expires; the quote-expiry cron releases the held booking, frees the beds, and
          detaches heldBookingId — the request stays QUOTE_SENT so an admin can re-quote)
```

The whole quote lifecycle holds capacity (#1254). Sending a quote reserves the
beds/guest-nights before the send is finalized, so a quote is never emailed for
dates it cannot reserve: if the lodge is full the send fails with `409` and no
quote is marked SENT. Acceptance retains the `AWAITING_REVIEW` hold for officer
review (#3415); only officer approval converts it. Requester cancel and quote
expiry can release an unaccepted hold. Officer decline can release an accepted
hold after retiring the request (see the booking-status section above).

Decline and the hold (#1365, broadened #1423): the admin **decline** route
declines a request in any of the seven held/editor states its status-guarded flip
claims — `VERIFIED`, `PRICED`, `QUOTED`, `QUOTE_SENT`, `ACCEPTED`, `QUERY_PENDING`,
`MODIFICATION_REQUESTED` (`DECLINABLE_BOOKING_REQUEST_STATUSES`). This is the same
set the admin panel shows the Decline button for, and every one can carry a live
`AWAITING_REVIEW` hold (a SCHOOL **manual** hold via `holdBookingRequestSlots`, or
the auto-hold-on-send #1280). A terminal/converted state
(`APPROVED`/`CONVERTED`/`DECLINED`/`CANCELLED`) or `NEW` is NOT in that set, so
decline `409`s and leaves any hold untouched. It runs **claim-first**: the
`DECLINED` flip happens FIRST, so a wrong-state decline never touches the held
booking; only AFTER the request is actually claimed does it release the hold via
the shared cancel path — cancelling the `AWAITING_REVIEW` held booking,
reconciling away its beds, and detaching `heldBookingId`, with the requester's
cancellation email suppressed (an admin decision, not a requester cancellation).
A held pointer that is stale or no longer a live `AWAITING_REVIEW` hold is simply
detached. SCHOOL requests use the same function (no type branch).

Correction and the quote (#2936): an officer may **correct** an unconverted
request — its dates, its party, its catering preference, its school name and its
contact details — from the six undecided states in
`CORRECTABLE_BOOKING_REQUEST_STATUSES` (decline also admits `ACCEPTED`), and
correcting it **re-opens** it. Every `DRAFT` and `SENT` quote flips to
`SUPERSEDED` in the same transaction as the
correction's status-and-version-guarded claim, `priceCents` is cleared and the
request returns to `VERIFIED`, so no price or quote can outlive the shape it was
computed from. `SUPERSEDED` again rather than `CANCELLED` — an officer retired
it — and again it is what kills the requester's live link, since
`loadSentQuoteByToken` requires `SENT`.

An **accepted** quote blocks the correction outright (`409`), on either
evidence: a quote row at `ACCEPTED`, or the request's own `acceptedQuoteId`,
which is set atomically with quote acceptance before any officer conversion.
Declining the agreement is the officer's deliberate act; editing cannot re-open
it. The claim itself additionally fences on `convertedBookingId: null` and
`acceptedQuoteId: null`, so the refusal holds under a race as well as at the
guard.

The hold follows decline's shape exactly: claim first, then release the
`AWAITING_REVIEW` hold through the shared cancel path with
`requireRequestHold: true`, then tell any member guests the hold had notified. A
correction that changes ONLY the catering preference keeps the hold — that is the
one corrected field a hold does not read. A release that fails is reported as a
correction that SAVED with its beds still held, never as a failed save, and so is
every other post-claim failure: the whole block is wrapped the way decline's is.

Beds a correction keeps, or fails to release, are swept by
`cron-quote-expiry-reminders`' stale-hold phase **once the request's last quote
response window has lapsed**, which is what selecting `VERIFIED` alongside
`MODIFICATION_REQUESTED` and `QUERY_PENDING` bought — `VERIFIED` is where a
correction leaves the request, and the expiry phase cannot see it because the
correction has just superseded the `SENT` quote that phase selects on.

**That qualifier is load-bearing, not throat-clearing.** The deadline is
`max(responseTokenExpiresAt)` across the request's quotes, and only a SENT quote
ever writes one — so a request that has never had a quote sent has no window, no
deadline, and is skipped on every tick for ever. Beds held on such a request by
the officer's own "Hold slots" and then kept by a catering-only correction (or
left behind by a release that failed) have **no** cron recovery at all; the
officer's Release button is the only thing that frees them. That is the same rule
that protects a deliberate re-hold (#1296) rather than a gap in this sweep, and
it is why the page says "once the window lapses" rather than "are swept".

**Correction and response fences (#2936, #3415).** A correction leaves the live
`VERIFIED` state, so the historical exclusion of only `DECLINED`/`CANCELLED`
could not protect the corrected envelope. Quote save claims the request's
`version`; quote send claims the quote while still `DRAFT`/`SENT`. Acceptance
takes `pg_advisory_xact_lock(1)`, re-reads the `SENT` quote and its request-owned
`AWAITING_REVIEW` hold, and claims `QUOTE_SENT -> ACCEPTED` with null accepted and
converted pointers. The quote's `SENT -> ACCEPTED` claim commits in that same
transaction; a lost claim rolls both writes back. Acceptance creates no payment
or conversion. A matching already-accepted retry is read-only, including after
officer approval, and never re-arms `PRICED`.

`MODIFY` and `QUERY` also take the global lifecycle lock (#3415, superseding
#2936's deliberately unfenced message writer). They re-read and claim the
loaded-version `QUOTE_SENT` request with no accepted pointer, require the quote
still `SENT`, then supersede that quote. A response that loses to acceptance,
correction, decline or cancellation returns `409` before changing either record.
See the [locking guide](CONCURRENCY_AND_LOCKING.md).

Because `QUOTE_SENT` (and other quote-bearing states) DO carry a live `SENT`
quote a requester could still act on, broadening decline reintroduces a
decline-vs-requester race. A DECLINED request is made untouchable by every other
actor:

- **Primary — retire the quote atomically with the claim.** The decline flips the
  outstanding `SENT` quote to `SUPERSEDED` in the SAME transaction as the
  `DECLINED` claim (and only when the claim actually landed, so a wrong-state
  decline still touches nothing). Since `loadSentQuoteByToken` requires
  `status === SENT`, this alone `409`s all four requester quote actions
  (accept / modify / query / cancel) on a still-live link, and makes the
  pre-expiry reminder cron — which selects only `SENT` quotes — skip the declined
  request instead of nudging it.
- **accept-wins-first:** acceptance leaves the request `ACCEPTED` and its hold
  `AWAITING_REVIEW`. An officer may still decline: the guarded `DECLINED` claim
  precedes release through the shared cancel path. Generic cancellation refuses
  an `ACCEPTED` linked request under the global lock; decline's prior retirement
  makes its release permissible. `requireRequestHold: true` requires the held
  booking to remain `AWAITING_REVIEW`, rather than detecting quote acceptance.
- **decline-wins-first (defence-in-depth for a POST already past its token
  load):** the decline claims `DECLINED` and releases the hold first
  (`heldBookingId` detached, `convertedBookingId` still null). The concurrent
  requester's acceptance and modify/query responses require the exact
  `QUOTE_SENT`/`SENT` pair under the global lock. A late response `409`s without
  resurrecting the request, changing its accepted terms, or creating a booking.
- **approval-wins-first:** only officer approval converts the hold. Its version
  claim prevents a stale decline from retiring the converted request; a hold
  release also refuses a booking that has left `AWAITING_REVIEW`.
- **admin re-send (symmetric admin-side backstop, #1504):** the admin quote
  re-send (`sendBookingRequestQuote`) closes the same narrow TOCTOU on the admin
  side. Its flip to `QUOTE_SENT` is a **status-guarded** `updateMany` that claims
  the request only while it is still in a quoteable state (the same live set
  `holdBookingRequestSlots` requires), committed BEFORE the quote email. So an
  admin re-send racing a concurrent decline in the narrow window after the hold's
  own status check `409`s ("...has been declined or cancelled.") and delivers no
  email, instead of resurrecting the just-`DECLINED` request to `QUOTE_SENT`.

**Lock-ordering invariant (#1423):** every transaction that writes both a
`BookingRequest` row and its `BookingRequestQuote` row(s) — the decline claim +
quote retirement, quote create, quote send, and the requester cancel /
modify / query — must lock the `BookingRequest` row FIRST, then the quote row(s).
Decline is claim-first and cannot swap, so all the others match its order; a
mismatched order lets a concurrent decline deadlock them (Postgres `40P01`), which
would surface as an unhandled `500` instead of a clean `409`. Preserve this order
when editing these paths.

As of #1385 the manual **Hold slots** admin UI entry is hidden on the generic
(non-SCHOOL) quote flow: auto-hold-on-send (#1280) reserves the beds across the
whole quote lifecycle, so a separate manual hold there is redundant and confusing.
This **supersedes** the earlier #1317 stance that the manual hold was deliberately
kept for all flows — that "kept for all flows" position now applies to SCHOOL only.
The manual Hold slots button is retained ONLY for SCHOOL requests, where it stays
meaningful: a school can be approved DIRECTLY without a sent quote and school
approval reuses the held booking (#1352), so the admin may need to reserve
capacity before that direct approval. The hold action itself (the
`/api/admin/booking-requests/[id]/hold` route and `holdBookingRequestSlots`) is
unchanged and stays type-agnostic — only the UI entry point is gated, and sending
a quote still reuses any existing hold idempotently. The hold scope covers every
request-converted PENDING booking, including requests approved DIRECTLY without a
quote — intended.

### Member whole-lodge requests (#2263)

A signed-in member may ask for sole occupancy of the lodge
(`POST /api/booking-requests/whole-lodge`). The row is an ordinary
`BookingRequest` — no new `BookingRequestType` and no new
`BookingRequestStatus` — discriminated everywhere by
`requestedByMemberId != null && exclusivityRequested`. It is the ONLY member-origin
kind of booking request; a public or school request always has
`requestedByMemberId` null.

```text
(member submits) -> VERIFIED   (no email verification: the requester is signed in,
                                so no verification token is ever issued; verifiedAt
                                is stamped at creation and the row lands straight
                                in the officer queue holding NO capacity)
VERIFIED -> APPROVED -> CONVERTED  (officer approves with a priced headcount; a
                                CONFIRMED booking is created, owned by the
                                requesting login member, with wholeLodgeHold
                                stamped by the approving admin. With the
                                Internet Banking and Xero modules both on it
                                carries NO Payment row: the member pays from
                                the booking page by card, or switches it to
                                Internet Banking, which mints the receivable
                                and raises the invoice then — the same
                                CONFIRMED -> PAID settlement every card or
                                IB capture takes. Credit the member asked for
                                on the request is applied at approval; credit
                                covering the whole price lands it PAID here.
                                With either module off, the legacy shape: a
                                PENDING INTERNET_BANKING Payment row invoiced
                                post-commit)
PRICED   -> APPROVED -> CONVERTED  (same transition, defensive: see the note
                                below — nothing sanctioned puts a member-origin
                                row in PRICED, and the approval accepts it
                                anyway rather than dead-ending a row that
                                somehow got there)
VERIFIED -> DECLINED           (officer declines; the note is audit-log-only)
VERIFIED -> CANCELLED          (the MEMBER withdraws it)
```

Opening card entry leaves the unpaid approval CONFIRMED with an uncaptured
Stripe PRIMARY attempt. It still reaches the applied-credit clamp, $0
settlement and finished-stay collection queue (`INV-PAY-140`); received,
refunded, invoiced or unverified payment evidence does not enter that branch.
Concurrent Internet Banking switches re-read the payment source under the
existing global/lodge locks and replay the winner's persisted hold fields
without another receivable (`INV-LOCK-002`); the replay re-runs the
idempotent invoice enqueue after the transaction.

**Why `PRICED` appears above when the prose below says these rows never reach it.**
Both are true and the difference matters. Nothing sanctioned can price a
member-origin row: `priceBookingRequest` throws `409` for it and the admin queue
offers no price control. But `approveMemberWholeLodgeRequest`'s status guard, and
its `updateMany` claim, both accept `{ VERIFIED, PRICED }`. That is deliberate
tolerance rather than an admission that the state is reachable: if a future change
(or a hand-run database fix) leaves such a row in `PRICED`, the officer can still
approve it instead of meeting a `409` on a row with no other way forward. The
guard is a wider door than the pipeline can currently reach — the narrow
statement "these rows never reach `PRICED`" describes what the code PRODUCES, and
this diagram line describes what the approval ACCEPTS.

**The quote lifecycle is refused, at the service layer.** `createBookingRequestQuote`,
`sendBookingRequestQuote`, `holdBookingRequestSlots` and `priceBookingRequest` each
throw `409` for a member-origin whole-lodge row, and the admin queue hides their
buttons. Hiding is the UX; the 409 is the guarantee. The reason is not tidiness:
quote-send auto-holds capacity (#1280), the quote email is a member-visible
pricing surface the design excludes, and requester-accept mints a duplicate
non-login member for somebody who already has a login account. So these rows
never reach `PRICED`/`QUOTED`/`QUOTE_SENT`/`QUERY_PENDING`/`MODIFICATION_REQUESTED`
and never carry `heldBookingId` — the shared pipeline still handles those states
if a row somehow acquires one, but nothing sanctioned produces one.

**Withdrawal** (`POST /api/booking-requests/whole-lodge/[id]/withdraw`) is a
status-guarded `updateMany` to `CANCELLED` whose WHERE also names
`requestedByMemberId` (ownership is part of the claim, so another member's id
behaves exactly like a non-existent one) **and `heldBookingId: null`**. That last
clause is load-bearing: member withdraw has no hold-release machinery, so
cancelling a row that holds beds would strand an `AWAITING_REVIEW` hold forever
with nothing left to release it. The blocked member gets the fixed `409`; the
resolution path is admin **decline**, which does release holds. Any stray `SENT`
quote is retired to `SUPERSEDED` in the same transaction, request row locked
first (the #1423 lock-ordering invariant). The loser of a
withdraw-vs-approve/decline race gets the same `409`.

**Decline** on a member-origin row keeps the officer's note in the audit metadata
ONLY: `declineReason` stays null on the row, and the decline email renders its
fixed generic body with no note and nothing derived from availability. The
school/public `declineReason` is the field the requester is SHOWN, and an
availability-derived sentence in it would be exactly the disclosure ADR-001
decision 6 forbids. Not persisting is deliberately stronger than
persist-and-filter: a null column cannot be leaked by a surface added later.

**Retention (owner decision OD-B).** `purgeExpiredBookingRequests` hard-deletes
member-origin `DECLINED` rows (already covered by the declined sweep) and
member-origin `CANCELLED` rows on the same 90-day clock. The `CANCELLED` sweep is
scoped to `requestedByMemberId != null` because a public request also reaches
`CANCELLED` (a requester cancelling their own quote) and OD-B decided retention
only for the member-origin flow. "My requests" therefore shows a bounded history,
and its copy says so.

**Member merge.** `BookingRequest.requestedByMemberId` is classified `move` in
`MEMBER_MERGE_RELATION_SPECS`: a loser's requests re-point to the surviving
member, who then owns them in "My requests" and may withdraw them. A merge can
transiently push the master past the 2-open-request cap. That is accepted: the
cap is a **creation-time guard, not an invariant** — it stops a member opening a
third request, and nothing in the system reads it as a promise that no member
ever holds more than two.

Token-link outcomes the requester can see:

- Valid `SENT` link: the quote is shown with options, price, and an expiry hint.
- Not found: `404` "This quote is not valid."
- Accepted quote: a durable read-only confirmation shows the accepted stay and total, including after the original token expires; the officer later approves or declines it.
- Replaced or requester-cancelled quote: a named terminal response points to the club or the most recent quote.
- Past expiry: `410` "This quote has expired." with a recover-by-contacting-the-club path.
- Any action after an admin declined the request (#1423): the decline retired the
  quote (`SENT` -> `SUPERSEDED`), so the link now returns the `409` "This quote is
  no longer active." above for accept / modify / query / cancel alike. In the rare
  case a requester POST loaded the still-`SENT` quote a moment before the
  retirement committed, the exact `SENT`/`QUOTE_SENT` claim under the global lock
  is the backstop and `409`s, creating no booking and never resurrecting the
  request (#3415).
- Accept racing the expiry / hold-release cron (owner-ratified, #1317): harmless.
  The accept and the cron both serialize on the booking advisory lock, so at most
  one side wins; the loser gets a safe conflict response it can retry, the quote
  link stays active, and no double-booking or data loss occurs.

Every requester transition (accept, cancel, modification request, question) is
written to AuditLog with `actor: "requester"`. Acceptance holds no new beds: the
quote's `AWAITING_REVIEW` hold already holds them, so it has no capacity revert. The
parent `BookingRequest` moves NEW -> VERIFIED -> QUOTED -> QUOTE_SENT -> ACCEPTED
(requester accept), then APPROVED/CONVERTED only after officer review. It may instead
move to CANCELLED (cancel), MODIFICATION_REQUESTED, or QUERY_PENDING. NEW -> VERIFIED
happens only when the requester presses "Confirm my email" on the page the emailed link
opens; opening the link changes nothing (`INV-AUTH-017`). When an admin
sends a quote, the email-delivery result is recorded so the team can tell whether the
requester actually received the link.

On a SCHOOL request, `pendingAdultCount` is a count of unnamed adults in the
quoted party, not a teacher identity. A sent quote's `AWAITING_REVIEW` hold has
one `BookingRequestPendingAdultReservationNight` count per lodge night in
addition to its named `BookingGuestNight` rows. An ACCEPTED quote keeps both
until an officer names the adults or declines the request. Naming one accepted
adult keeps the request ACCEPTED and the accepted snapshot immutable; under
global then lodge locks it proves the original-to-current party mapping,
claims the request version, aligns provisional held prices with the selected
accepted snapshot, and creates real guest nights while reducing the anonymous
count in one transaction (#3794). Existing guest/night identities and accepted
terms stay fixed; lost claims and failures leave no partial price/name write.
Approval is refused while any pending count
or reservation remains. Once names are complete, school approval proves the
accepted-party mapping under its locks before claiming conversion; it retains
each person's accepted cents and held guest id. Missing or inconsistent
accepted snapshots refuse conversion. Hold cancellation removes the reservation in the same
transaction as the booking status flip.

The response window (default 14 days) and a pre-expiry reminder lead time are
admin-configurable under Booking Policies -> Public Booking Requests. The
`quote-expiry-reminders` cron sends one reminder per quote inside the lead window,
rotating the response token so the reminder email carries a fresh working link
(set the reminder lead to 0 to disable reminders). The same cron also releases
the auto-hold behind any SENT quote whose link has expired (#1254): it cancels
the AWAITING_REVIEW held booking, reconciles away its beds, and detaches
`heldBookingId` so the freed capacity is reusable and a re-quote never reuses a
released row. This release runs even when reminders are disabled. The same cron
phase also frees holds stuck behind a MODIFICATION_REQUESTED / QUERY_PENDING
request that has no outstanding SENT quote, once the latest response window
(`max(responseTokenExpiresAt)` across its quotes) has lapsed — otherwise a
"please change X" / "I have a question" bounce would hold a bed indefinitely.
This release only fires when the held booking was itself placed on or before
that deadline: a hold that post-dates the lapsed window — e.g. an admin manually
re-held a SCHOOL request via "Hold slots" (now a school-only UI action, #1385)
after its original quote window had passed — is kept, so the next cron tick never
undoes the deliberate re-hold (#1296).

Because an admin can cancel a held booking directly (every sent quote leaves one,
tagged "Held" on the bed board), `heldBookingId` is detached wherever such a hold
is cancelled — both in the booking-cancel service and defensively in
`holdBookingRequestSlots`, which re-validates the pointed-to booking is still a
live AWAITING_REVIEW hold before reusing it and otherwise creates a fresh hold.
This stops a re-quote from reusing a cancelled row and 409-ing on accept (#1254).

School group requests share this quote lifecycle. The public form shows a soft
warning above 25 total students, teachers, and parent helpers because a club
member must host larger groups, but the hard submission limit remains lodge
capacity. Admins can adjust the bulk child counts, and **saving the quote is
where that adjustment lands** (#3412): the regenerated guest list is persisted
on the request in the transaction that mints the quote, so pricing, the sent
quote's breakdown, the send-time hold and approval all read one list. Approval
applies the same override through the same resolver, and still reprices and
rechecks per-night capacity against that final list. What the resolver
guarantees is
[`INV-ADDPAY-008`](invariants/additional-payment-chasing.md#inv-addpay-008); why
a live hold makes a count change a refusal rather than a re-size is
[`INV-ADDPAY-006`](invariants/additional-payment-chasing.md#inv-addpay-006).
Both writes are claims rather than overwrites: the request row on
version/status/hold, and the quote row on its own status, so neither a save nor
a send that lost a race writes anything or emails anybody.
The non-login records these flows create are classified by `Member.role`, not
counted as paying members: school groups (the school contact and each teacher)
get role `SCHOOL`, and general public booking-request contacts get `NON_MEMBER`.
Both non-member roles grant no access, are excluded from member rosters, and never
owe a membership subscription (see Member roles in `docs/ARCHITECTURE.md`). At
school conversion the booking lodge's **Who can be hut leader for school
bookings** setting is sampled once (#3819, replacing #3416's club-wide switch):
unless the lodge ticks **A teacher on the booking**, teachers remain named
guests and school contact people but receive no assignment or PIN email. When
it is ticked, the conversion also creates their lodge-scoped hut-leader
assignments, from arrival to the night before checkout, and sends the
post-commit PIN emails. If the club's default lodge changes between that read
and the lodge lock, the approval refuses with a 409 and can be retried.

After conversion (or while a hold booking exists), the resulting booking keeps
the negotiated flat price and the standard edit endpoints refuse it — editing
a quoted booking's dates or party is done by re-pricing or issuing a revised
quote from the booking request, never by season-rate repricing
(`docs/DOMAIN_INVARIANTS.md`, #1032).

## Payment Lifecycle

Known statuses: `PENDING`, `PROCESSING`, `SUCCEEDED`, `FAILED`, `REFUNDED`,
`PARTIALLY_REFUNDED`. Known sources: `STRIPE`, `INTERNET_BANKING`.

```text
PENDING -> PROCESSING -> SUCCEEDED
PENDING/PROCESSING -> FAILED
SUCCEEDED -> PARTIALLY_REFUNDED -> REFUNDED
REFUNDED/PARTIALLY_REFUNDED -> (repay, #1765) fresh PRIMARY transaction on the
  same Payment: PENDING/PROCESSING -> SUCCEEDED
```

No write of an intent's ledger row moves a captured transaction back
(`INV-PAY-132`, #4081): a PENDING or PROCESSING write, or a late SUCCEEDED one,
that lands on a SUCCEEDED or refunded row keeps that row's status.

Booking cancellation honors these transitions (#1473): only a never-captured
payment flips to FAILED at cancel, decided on transaction-ledger capture
evidence — the aggregate mirror alone can lie, because inbound reconciliation
folds modification credit notes worded as refunds into `refundedAmountCents` /
`PARTIALLY_REFUNDED` on never-captured Internet Banking payments (see
`docs/DOMAIN_INVARIANTS.md`). Since #3979 a note worded as an *invoice
correction* never folds: it lowered an invoice nobody had paid, so it is a price
correction, not a refund (`INV-PAY-126`). Genuinely captured payments survive
the cancel unchanged — no *transaction* ever leaves the refunded states.

Repay-after-refund (#1765): a booking that was paid, then deliberately
refunded, then left (or re-put) in a payable status legitimately owes a fresh
payment — refund + promo reprice can produce this. The model is a **fresh
`PRIMARY` `PaymentTransaction` on the same `Payment` row**; the refunded
transaction is immutable history. Because a fully refunded Stripe
PaymentIntent keeps `status: "succeeded"` forever (refunds hang off the
charge), every reconciliation entry point discriminates *refund history* from
*crashed-webhook recovery* on the local transaction ledger, never on the
intent status: a transaction in `REFUNDED`/`PARTIALLY_REFUNDED` is history and
is never re-admitted as settlement (`markBookingPaymentSucceeded` throws;
`create-payment-intent` supersedes the stale pointer and mints a fresh
card-entry intent at the current effective price under a per-repay-generation
idempotency key `pi_<bookingId>_repay_<supersededIntentId>`), while a
transaction still `PENDING`/`PROCESSING` against a succeeded intent is genuine
recovery and reconciles exactly as before. After a repay settles, the Payment
AGGREGATE returns to `PARTIALLY_REFUNDED` (gross captured across generations
minus what was refunded), so the mirror invariant is net-based —
`(amountCents − refundedAmountCents) + creditAppliedCents = finalPriceCents`
at repay settlement (see `docs/DOMAIN_INVARIANTS.md`). The repay path assumes
no saved card: it always goes through the immediate card-entry PaymentIntent
flow.

Superseded capture (#4300, `INV-PAY-138`): a capture on an intent an edit
superseded belongs to the superseded-intent machinery, which refunds it (or
holds it for the treasurer on a cancelled booking), so it never settles the
booking. The settle refuses it under `lock(1)` with the outcome
`superseded_capture`: the transaction row records the capture, the booking
stays payable, nothing is confirmed or invoiced, and admins get the unmuteable
`admin-superseded-capture-refused` alert. The webhook and the card doors ask
the same reading first (`queueSupersededPaymentIntentRefundRecovery`); the pay
step and the `/pay` link then mint a repay intent under
`..._repay_<supersededIntentId>_<amount>_<currency>` and say the earlier
payment is going back (`previousPaymentRefunding`), and `confirm-payment`
answers 409 `SUPERSEDED_CARD_PAYMENT_REFUNDING`, also for a captured intent of
the booking its pointer has moved past. Neither reuse arm hands out an intent
a superseded row still names; one being paid answers `PAYMENT_PROCESSING` in
its own words. After a redirect method returns the payer with `payment_intent`
and `redirect_status` in the address, or an in-page confirmation resolves
`processing`, every card surface asks the server what it did and never shows
the pay buttons again (#4955). An in-page `succeeded` is asked about too on the
`/pay` link, booking page and pay step; the additional payment and group settle
cards take Stripe.js's word there, backed by the webhook. The server checks
are: the `/pay` link its `checkCardSuccess`, the booking page and pay step `confirm-payment` (a
`processing` intent, or a returned success it cannot vouch for, asks
`create-payment-intent`, which settles a succeeded intent or hands it back),
the additional payment `confirm-modification-payment` then its secret door,
and the group settle its settle route. Each return URL names its surface
(`stripe_return`), so a surface never checks another's intent. The `/pay`
door's 410 for a booking already paid carries `BOOKING_ALREADY_PAID`, which
the link reads as paid (the webhook settled first); its other 410s stay
unconfirmed.

Saved-card provenance (#3269, `INV-PAY-053`). Two writers put a
`stripePaymentMethodId` on a `Payment` row and only one of them saves a card:
`markBookingSetupIntentSucceeded` writes it together with `stripeSetupIntentId`
(the card is attached to the customer for off-session reuse), while
`markBookingPaymentSucceeded` writes the one-off PaymentIntent's card, which
Stripe refuses to charge again. Every off-session charge path therefore asks
`src/lib/saved-payment-method.ts`, which offers a card only when customer,
payment method and SetupIntent are all on the same row. The settlement cron,
admin confirm-pending-guests and the two readers that predict a charge (the
member page's "will charge" wording, the payment-link `not_payable` gate) ask
`savedPaymentMethodForBooking` — the booking's own row first, then its split
parent's; `charge-saved-method` asks `reusableSavedPaymentMethodOnRow` for the
own row only, because it records the capture on the row it read and creates
none. No charge claim writes the card column: `savedPaymentMethodRowStamp`
writes the customer onto the row and nothing else, so a parent's one-off
checkout card can no longer be laundered onto the child by being copied, and a
claim cannot resurrect an own-row card that a concurrent replacement SetupIntent
mint just cleared. A capture still records the card that paid on its ledger row
(`markBookingPaymentSucceeded`), and `reconcilePaymentAggregates` mirrors it
onto the `Payment` row only when that row carries no SetupIntent (`INV-PAY-054`,
"the ledger never moves a saved card"). What that buys: a row carrying a
SetupIntent holds that intent's card or nothing, so the provenance proxy is
exact for every row written since the rule shipped — a one-off capture sitting
beside a saved card's SetupIntent survives only in legacy rows, where #3268's
terminal handling of a Stripe refusal is the backstop — and the copy on a row
without a SetupIntent never reads as reusable, which is also why the laundered
rows production already holds read as no card, without a migration. The row
itself still transitions exactly as before — this changes
which bookings enter `PENDING -> PROCESSING` off-session, not what happens once
they do.

Saved-card charge attempt (#3267, `INV-PAY-055`). Every off-session charge of a
saved card — the settlement cron, admin confirm-pending-guests and
`charge-saved-method` — is one PRIMARY Stripe `PaymentTransaction` created
inside the caller's claim transaction (under `lock(1)` and the lodge lock,
after the PENDING -> CONFIRMED claim) BEFORE Stripe is asked, with its own
Stripe idempotency key stored on `reference`. Two key shapes are read as an
attempt row's: `pending_charge_<bookingId>_<rowId>` and the `_v2` key (that key
plus `_v2`). A new attempt mints the `_v2` key (`mintedSavedCardChargeKey`,
#4682), and an asynchronous capture of one is adopted by the attempt id its
metadata carries. An original-key row minted before that is re-sent under its
stored key. The charge's metadata names the row (`savedCardAttemptId`) only under
a `_v2` key, so a re-sent key always sends its first body:

```text
attempt row: PENDING (no intent id)  -- Stripe asked, intent returned -->
  SUCCEEDED (captured)                            [booking -> PAID]
  PROCESSING (requires_action / processing / …)   [claim released, webhook or next attempt resolves]
  FAILED (canceled / requires_payment_method)     [claim released, next attempt is fresh]
attempt row: PENDING  -- Stripe THREW -->
  definite (card_error, invalid_request_error, idempotency_error, authentication_error)
      -> FAILED, then the error is rethrown        [next attempt mints a fresh key]
  ambiguous (api_error, rate limit, connection, unknown)
      -> stays PENDING, error rethrown             [next attempt replays THIS row]
next attempt finds an unresolved (PENDING/PROCESSING) attempt row:
  same card, intent known      -> replay: RETRIEVE that intent (no new charge)
  same card, no intent yet     -> replay: re-send its key (Stripe answers or executes once)
                                  ... unless the row is older than 23h -> REFUSED
                                      (`attempt_key_expired`: Stripe's key window is
                                       24h, so a re-send after it is a NEW charge)
  different card               -> FAILED (reason suffixed `:superseded_by_new_card`),
                                  its intent cancelled best-effort after commit;
                                  one found already `succeeded` IS the capture;
                                  one found still `processing` is put BACK to
                                  PROCESSING and IS the answer (never charged beside)
next attempt finds a PRIMARY row still holding captured cash -> REFUSED
  (`SavedCardChargeRefusedError`: claim rolls back, admins alerted, no charge)
  ... unless the superseded machinery owns it (#4300, `INV-PAY-138`; every row
  is read first, and real money taken - or a capture owed back only in part -
  is `captured_primary_exists` whatever else is found):
    its refund in flight, owing back in full   -> not money taken: charge as usual
    only its cancel row names it              -> REFUSED (`superseded_capture_returning`)
    its refund dead (retries spent)            -> REFUSED (`superseded_refund_stopped`,
                                                  a person acts: Refunds owed / Stuck States)
  after the rollback, whichever refusal won, the refusing door hands every
  capture only a cancel row names to its refund
  (`handOffSupersededCaptureAfterRefusal`), so that capture no longer holds
  the next attempt back; a real capture or a stopped refund still refuses
`payment_intent.succeeded` / `.payment_failed` for an intent the ledger does not know
  -> adopt the PENDING/PROCESSING no-intent attempt row, settle it, then handle as
     usual (lost-response recovery), linked exactly by
       the event's saved-card `request.idempotency_key` = the row's `reference`, or
       no saved-card key (`request` null: an asynchronous capture, and every
       redelivery of it) -> the metadata's `savedCardAttemptId` = the row's id,
       its payment this booking's and its key the `_v2` shape (#4646)
     the row write is claimed on "still no intent": a lost adoption writes nothing
     an original-key attempt (minted before #4682) has neither link
     for an asynchronous capture
       -> stays PENDING, ends at `attempt_key_expired`, alerted as unmatched
```

Every write onto an attempt row is FORWARD ONLY. A capture is written over
anything but refund history; a non-capture only over an unresolved row. So a
`processing` answer a path retrieved cannot undo a `succeeded` the webhook has
already recorded, and each path's locked release re-reads the booking under its
locks and hands the claim back only while it is still CONFIRMED — a booking the
webhook has since settled PAID is left alone.

The claim is durable (#4993, `INV-PAY-158`): all three paths stamp
`Booking.savedCardClaimAt` in the PENDING -> CONFIRMED write, and every release
(CONFIRMED -> PENDING) and every PAID promotion clears it in the same guarded
write. All three release through one helper (`runSavedCardClaimRelease`) with
its own 5 s / 10 s budget and one retry on P2028/P2034; a release that still
fails writes a critical `booking.saved_card_claim_release_failed` audit row
and leaves the marker for recovery.

Before #3267 all three paths shared one key, `pending_charge_<bookingId>`, so
the admin route's different metadata could only ever answer an idempotency
parameter-mismatch error, and a re-saved card was refused for 24 hours. The
double-charge guard that key stood in for now lives on the ledger under the
claim's locks — which is why `charge-saved-method`, which used to charge with
no claim at all, now takes the same PENDING -> CONFIRMED claim as the other
two paths and releases it (CONFIRMED -> PENDING, hold restored) when nothing
is captured.

Duplicate capture on an already-PAID booking (#1992): when a success arrives
carrying the SAME intent the booking settled with, every reconciliation path
returns `already_paid` unchanged (webhook redelivery, confirm-payment racing
the webhook, payment-link reconcile, a saved-card charge attempt replayed by
the cron, charge-saved-method or confirm-pending-guests — since #3267 a replay
retrieves the recorded attempt's own intent rather than re-sending a shared
`pending_charge_` key, see "Saved-card charge attempt" above).

The PAID claim records which row settled the booking
(`Payment.settledByTransactionId`, #4211): the card capture, or the cash or
bank receipt's PRIMARY row. The manual mark-paid reversal clears it.

A COMPLETED booking is judged exactly as a PAID one (#4285): the post-stay
cron's `PAID -> COMPLETED` ends the stay, not the settlement, so every row
below holds on it, the booking stays COMPLETED, and a finished stay's beds are
not reconciled. Before #4285 any success arriving on a COMPLETED booking threw
"not payable" (or was refused as a stale amount), a 500 Stripe retried for
three days. With no record and nothing else holding money, a lone capture keeps
silently only as a replay of one the app had already recorded (its row was
`SUCCEEDED` before this delivery, with no "not yet settled" flag standing for
it, below); one never recorded before is new money, kept whatever its amount as
`duplicate_capture_kept` with the `new-capture` alert. That alert is owed from
the settle's transaction (an `AlertCooldown` marker) until it is delivered: the
capture's next arrival re-alerts while it stands, and the payments cron's
`duplicate-capture-kept-alert` task sends it an hour on otherwise, re-judged
first in one read-only `RepeatableRead` snapshot. It waits while a card refund
operation that may take from this capture is in flight (its own row or intent,
a plan with a slice of it, or no plan yet); any other operation, such as an
additional-payment charge, never holds it back. It is moot, and clears
silently, for a capture whose card no longer holds money, a booking gone, or a
capture the superseded or duplicate-capture machinery owns. Who else holds money is read the way an
admin is told (`readOtherSettledCaptureWhere`'s `readTellingWhere`, the Xero
conflict's reading), by the settle's alert and the drain alike, so a capture
behind a dead cancel, or one whose duplicate-capture refund Stripe failed later
and open rows owe back less than all it holds, is named. That reading counts PRIMARY rows by
ledger status, so "no other payment" is worded as none the app counts as
settling the booking. A booking cancelled since is told as
`new-capture-closed`, naming the cancellation's recorded refund, its card
refund read in that snapshot as the booking page reads it
(`readCancelledCardRefund`): refunded only once its row SUCCEEDED and no
refund it made that Stripe failed later is owed again; planned but not sent
while it or such a refund is on its way or dead; closed as paid another way,
with what the close left unpaid; and, where only a refund that failed later
was closed that way, that part by its amount (#4285 review).
An organiser-card child's is its debt to the group organiser's card
(`readOrganiserChildCancelledCardRefund`; a refund failed later reopens it
once, and a second leaves it dead),
and is said so. A card refund shortfall's bank and check parts are said as
their hand-back tasks stand: owed, paid, or closed. Another payment holding money is told
as `new-capture-later-payment`. Every alert shows what the card still holds: its
amount less the card refunds recorded against it (`sumRecordedRefundsForCapture`),
since a refund as account credit is placed on the capture's ledger row while
the money stays on the card. Any delivered alert for the capture clears the marker. A
replay that meets that clear part way holds the marker until its settle commits, or
finds it gone and answers already paid, so a delivered alert is never owed again (ALP-1248). A
send whose daily cooldown was claimed before a crash waits out that day, so the
worst case is about 24 hours.

Every saved-card path writes its capture `SUCCEEDED` on the attempt row before
it settles the booking, and that write records a "not yet settled" flag
(`unsettled-capture-marker.ts`, an `AlertCooldown` row keyed by the intent,
#5240). The settle consumes it under `lock(1)`; a consumed flag makes the
capture new money whatever its row's status, so a capture whose caller stopped
or threw before the settle is still kept and alerted on its next arrival on a
booking paid another way. A flag nothing consumes is checked by the same cron
task an hour on, in a transaction that reads the payment's recorded settler and
claims the flag by its delete: cleared for a capture gone, holding no money, or
recorded as the settler. On a PAID or COMPLETED booking the guard judges it as
its arrival would. Kept and told, for any reason: the flag becomes the owed
alert, sent in that run with the guard's own reason (`not-recorded` and
`settler-released` travel in the owed marker's key). Kept silently (the
superseded or duplicate-capture machinery owns it, or a cancel in flight holds
it): the flag waits and is judged again each run, since the cancel may die and
leave the money kept and told; at seven days it is cleared. Refunded, because
another payment is the settlement (a card, cash or a bank receipt, or the
capture's own duplicate-capture refund is re-sent): the flag waits for the
webhook, which refunds it, so nobody is told "kept" about money then refunded;
at seven days Stripe's retries are over, so it becomes an owed
`unsettled-saved-card` alert instead, as does a capture no longer `SUCCEEDED`.
That alert is due an hour later, not in the same run, so an arrival that lost
the flag to the cron and refunds the capture has committed its refund before
the alert is judged, and no "kept" alert goes beside the refund. Known limits:
a promoted alert that cannot go out in its run (a refund in flight, a send that
throws, the day's cooldown) is retried by the drain, which keeps its reason; but
a refund-verdict capture alerted at day seven can still be refunded by a later
arrival (a manual redelivery from Stripe, or intent recovery), so the officers
may see "kept" and then the refund. A flag on any other booking waits for its
webhook. A waiting flag is never
re-stamped; at seven days on any other booking the error is logged for a person
to check, and only then is the flag cleared, so a crash between the two repeats
the log rather than losing it. Every due flag is read on each run, a page at a
time, so waiting flags never hide a newer one, and a failure of this step as a
whole is logged and recorded in the run's result while the owed alerts are
still drained. A duplicate-capture refund the retry finishes records the settler then
recorded on the payment in its history entry, as the inline refund does.

A card capture also settles a booking parked in `AWAITING_REVIEW`, and its review
stays open (`INV-MOD-013`). An officer's "record as paid" still throws there, and
so does a capture once the review is `REJECTED`: its cancel commits next, and the
webhook's retry refunds the capture against the `CANCELLED` booking.
Every other status the settle cannot pay from (CANCELLED, BUMPED, WAITLISTED,
WAITLIST_OFFERED) throws for both. The webhook's stale-amount check (#1161)
still guards an unpaid booking; it skips a PAID or COMPLETED one, whose capture
the settle only keeps or refunds.

```text
recorded settler arrives again             -> already_paid, never refunded
other capture arrives, settler holds cash  -> duplicate refund (below)
no usable record, another capture holds    -> duplicate_capture_kept: kept,
  cash (paid before #4211, by the draining    nothing refunded; unmuteable
  colour, or a settler that no longer holds   admin-duplicate-capture-kept
  money)                                      alert, once a day per capture
recorded settler no longer holds money,    -> duplicate_capture_kept: kept,
  nothing else does                            alert says this payment may now
                                               pay for the booking (owned
                                               duplicate: re-sends its refund;
                                               settler the superseded
                                               machinery holds: silent keep)
```

A success carrying a DIFFERENT intent while the recorded settler still holds
net cash is double money (the residual #1967 split-child link-vs-auto-charge
window, or a third capture from stale tabs) and is auto-refunded: the
duplicate's transaction goes `SUCCEEDED -> REFUNDED` via a durable
`duplicate_capture_<bookingId>_<pi>` recovery operation, the settlement
transaction and the booking's PAID (or COMPLETED) status are untouched, and
`markBookingPaymentSucceeded` reports `duplicate_capture_refunded` /
`duplicate_capture_refund_failed`. A fully `REFUNDED` prior capture is history
(#1765), never a settlement a repay generation could "duplicate". All of it is
decided under `lock(1)`; a capture a duplicate-capture refund already owns, at
any status, re-sends only its own refund (`INV-PAY-043`).

Audit trail (#2008): the auto-refund is recorded as a durable, ADMIN-ONLY
`BookingEvent` once its recovery operation reaches `SUCCEEDED` — a `REFUNDED`
event carrying a `duplicate_capture_refund` discriminator in its `snapshot`
(`src/lib/duplicate-capture-refund-event.ts`). It is written exactly once
across the inline and cron-replay paths, each gated on the operation's terminal
`SUCCEEDED` transition (`count > 0`). Because the discriminator makes
`isDuplicateCaptureRefundEvent` true, `resolveBookingNarrative` EXCLUDES it from
the settlement finder, so a later member cancellation never misreads it as its
own refund clause. The admin booking-history timeline renders it with honest
copy ("Duplicate capture auto-refunded — the booking's settlement is
unaffected"), while the shared member/guest narrative and every member-facing
surface show nothing new. The rest of the audit trail (recovery-operation row,
`PaymentRefund` ledger entries, error log, and the dedicated #2007 admin alert)
is unchanged.

Capacity race (#740, #4125): a payment that succeeds after the final capacity
claim failed cancels the booking in the claim, which also writes the
`capacity_claim_failed_refund_recovery_<bookingId>_<pi>` row with the frozen
refund plan. The `CANCELLED` event (written before the refund is attempted)
says the full amount "is being refunded" and carries
`cancelledBecause: "capacity_race"`, so the member is never told they
cancelled it. The `REFUNDED` event is written once the refund is made, for the
plan's total (never the full charge), by whichever close moves the row to
`SUCCEEDED`: the inline attempt's close or the recovery runner's, in the
same transaction as that close (`closeRefundRowRecordingEvent`, which a member
cancel's close shares since #4145), so a
crash cannot leave the row closed without its event, and a failed insert
leaves the row open for the runner's replay. A close that finds the row
already closed writes nothing, so the event lands exactly once. The inline
close takes the row only while it is still on the plan the attempt sent
(#4144), so a row re-planned after Stripe later failed the refund stays open
and owed, with no event. Until it lands, the booking
page and the payment-link page read the row
(`readCancelledCardRefund`, which reads a member cancel's
`booking_cancel_refund_recovery_<bookingId>` row the same way): still being
sent says "on its way to your original payment method"; a dead row (retries
spent, or failed with no retry) says the club will be in touch - as does a
dead card part of a card refund shortfall; a row closed "Paid another way"
says so, with what its record paid back and left unpaid (the slices Stripe had
made first, a member cancel's or a capacity race's, are recorded by that close
and said apart, as is another row's refund the runner made, and what the
sentence does not say - the rest past the plan, or a part its payment no longer
held - is followed up). A capacity race's refund is never told as more than its
rows' frozen plans together (`cardRefundPlanCents`), whatever its state: a
`CANCELLED` snapshot written before #4125 froze the full charge; a capacity race's row the runner closed before #4125,
which wrote no event, says it was refunded. A refund its event recorded that
Stripe later fails is said by the row owing it again, as for a member cancel
(#4166). No cancellation policy decided a
capacity-race refund, so its narrative names none. That settle records no
`MEMBER_PAID` event, so the narrative takes the payment from the `CANCELLED`
snapshot, whose `settledAmountCents` is the plan's total: when the payment
ledger showed less refundable than the charge (or nothing - an empty plan,
which never reads "no refund was due"), the rest is neither refunded nor
retained, and the narrative says the club will be in touch about it. That
promise is backed by a once-ever officers' alert on the booking naming the
rest (`alertCapacityRaceRefundShortfall`) and (#4154, `INV-PAY-135`) by a
hand-back task to check for it, raised OPEN in the void's claim. The void also
records, as its last write, the member's email and the officers' notice of the
cancellation (ALP-1376, `INV-PAY-193`; "Email Retry Lifecycle" below), so
they are told once whichever card door lands first. The
narrative counts every settlement event of a capacity race, so the task
marked paid back (its REFUNDED event) removes the follow-up line; dismissed,
the line says the club checked the rest and closed it.

### A succeeded app intent no PRIMARY row settles (#4624)

`handlePaymentIntentSucceeded` routes an intent the app created (it carries
`bookingId`, `appPaymentIntentRoute`) through its routes in order, and only
an intent that falls through all of them reaches the unmatched branch:

```text
payment_intent.succeeded, app metadata
  type group_settlement            -> organiser settlement (never unmatched)
  superseded machinery owns it     -> its refund or hold   (never unmatched)
  type modification_additional     -> additional-ask handler (never unmatched)
  row by intent id, else saved-card attempt adopted by event.request.idempotency_key
  or (#4646) by the metadata's savedCardAttemptId,
  else the row by intent id read once more
    PRIMARY row                    -> settle the booking as usual
    no row | non-PRIMARY row       -> UnrecognisedStripePayment (APP_INTENT_NO_TRANSACTION |
                                      APP_INTENT_NOT_PRIMARY), one admin alert, event COMPLETED
```

Nothing about the booking, its payment, ledger or Xero is written on that
branch; the alert is once ever per PaymentIntent and a failed send fails the
event so Stripe redelivers (`INV-INT-033`). Which minting flows can reach it:

| Flow or kind | Reaches it? | Expected or lost money | Why |
| --- | --- | --- | --- |
| Pay step and `/pay` link, PRIMARY | No | - | `attachMintedCardIntent` writes the PRIMARY row under lock(1) before the client secret leaves the server; a refused attach cancels the intent and never hands the secret out |
| Saved-card charge, answer received (`chargeSavedCardAttempt`) | No | - | The request's `settleSavedCardChargeAttempt` writes the intent onto the attempt row. It can commit after the webhook's first read and before `adoptSavedCardChargeAttemptForIntent`, which then finds no row without an intent; so the webhook reads the row by intent id once more before calling the payment unmatched, finds the PRIMARY row, and settles as usual (`already_paid` when the request settled first) |
| Saved-card charge, answer lost, Stripe attributes the capture to the request | No | - | `adoptSavedCardChargeAttemptForIntent` adopts it by `event.request.idempotency_key` |
| Saved-card charge under a `_v2` key, answer lost, capture asynchronous (`event.request` null) | No | - | `adoptSavedCardChargeAttemptForIntent` adopts it by the attempt id the metadata carries (`savedCardAttemptId`, #4646); a redelivery finds the row by intent id. A new attempt mints this key (#4682) |
| Saved-card charge under the original key (rows minted before #4682), answer lost, capture asynchronous; or the attempt row already ended | Yes, `APP_INTENT_NO_TRANSACTION` | Lost money | The card was charged and no row can be linked: the original key's metadata names no row, and an ended row is never adopted. The attempt ends at `attempt_key_expired`, and a redelivered event reaches the same branch |
| An app intent confirmed outside the app after its attach was refused or never ran (dashboard or API) | Yes, `APP_INTENT_NO_TRANSACTION` | Lost money | No row was ever written for it |
| An intent another deployment minted on the same Stripe account (its `bookingId` is not here) | Yes, `APP_INTENT_NO_TRANSACTION` | Unexpected: money this app holds no record of | One deployment serves one club, so it should not happen. Each deployment needs its own Stripe account or test sandbox: staging, development and CI sharing one test account would record each other's app intents. Their emails are held off production, so the cost there is only rows |
| Additional asks: edit, review charge, currency and price re-issue, released credit | No | - | Each carries `type: ADDITIONAL_ASK_INTENT_TYPE` and is routed to `handleAdditionalModificationPaymentSucceeded` first |
| An ADDITIONAL row whose intent is not marked an additional ask: no current minter writes one; a legacy row `ensurePaymentTransactionsBackfilled` writes from `Payment.additionalPaymentIntentId` for an intent minted without the type would be one | Yes, `APP_INTENT_NOT_PRIMARY` | Lost money | Neither the booking path nor the additional-ask path settles it |
| Group organiser settlement | No | - | `type: GROUP_SETTLEMENT_INTENT_TYPE`, routed first to `applyGroupSettlementSucceeded` |
| Superseded intent with a live cancel or owed-back capture | No | - | `queueSupersededPaymentIntentRefundRecovery` owns it |
| Pre-ledger payment (intent only on `Payment`) | No | - | `findPaymentTransactionByIntentId` backfills a PRIMARY row |
| Booking hard-deleted | No | - | Only a DRAFT with no financial history is deleted (`deleteBooking`) |

So every case that reaches the branch today is money nothing records, and
each alerts; the expected cases are the routes above it, each pinned silent in
`stripe-webhook-alerts.test.ts` ("#4624").

### Saved card (SetupIntent) on a PENDING non-member-guest booking (#3266)

A PENDING booking with non-member guests is not charged at booking time; the
member saves a card through a Stripe SetupIntent and the cron (or an admin
charge route) charges it closer to check-in. The card lives on the `Payment`
row as `stripePaymentMethodId`, beside `stripeSetupIntentId` and
`stripeCustomerId`, and every charge path reads the card column without asking
Stripe first — so the column must only ever name a card that may be charged
(`INV-PAY-052`).

```text
no card on row  --(member opens "Save Payment Method"; route mints)-->  intent open
   row: stripeSetupIntentId = new intent, stripeCustomerId set,
        stripePaymentMethodId = NULL        <- a replacement CLEARS the old card
intent open  --(setup_intent.succeeded webhook, or the route's re-adopt arm)-->  card saved
   row: stripePaymentMethodId = the intent's card    (markBookingSetupIntentSucceeded)
intent open  --(setup_intent.canceled)-->  intent canceled  (row UNCHANGED: the id is kept so the next
   mint's idempotency key chains from it; card untouched)
card saved   --(member mints a replacement)-->  intent open  (card cleared again)
card saved   --(terminal Stripe refusal on charge, #3268)-->  no card on row
   row: stripePaymentMethodId = NULL, stripeSetupIntentId LEFT IN PLACE (succeeded)
```

`POST /api/payments/create-setup-intent`, when the row already names an intent,
decides from the intent's live status plus the row's card column:

| Stored intent | Row card | Route does |
| --- | --- | --- |
| open (has a client secret, not canceled) | any | hands back the existing client secret; no new intent |
| succeeded | this intent's OWN card | re-stamps it (a no-op write), answers `alreadySaved`; Stripe is not asked |
| succeeded | NULL or a DIFFERENT card, and Stripe still reports the intent's card attached to the row's customer | stamps it, answers `alreadySaved` — the webhook simply had not landed yet |
| succeeded | NULL or a DIFFERENT card, and the intent's card is detached, belongs to another customer, or is `resource_missing` | mints a fresh SetupIntent under the chained key `seti_<bookingId>_<oldIntentId>`; card stays NULL until that one succeeds |
| succeeded | NULL or a DIFFERENT card, and Stripe fails for any other reason | 500 — not a verdict either way, so nothing is stamped and nothing minted |
| canceled, or no client secret | any | mints a fresh SetupIntent under the chained key, clearing the card |

The verdict in the middle three rows is `classifySucceededSetupIntentCard`
(`setup-intent-card.ts`), and the `setup_intent.succeeded` webhook applies the
SAME one — it is the one rule for adopting a succeeded intent's card. The
webhook adds the guard the route satisfies by construction: it stamps only when
the row STILL names this intent (a redelivery for an intent the row has since
replaced writes nothing), and `markBookingSetupIntentSucceeded` re-checks that
under the write (`updateMany` on `bookingId` + `stripeSetupIntentId`, card column
only; the intent id is written by the mint alone). `setup_intent.canceled`
writes nothing: nulling the id sent the next mint back to the
`seti_<bookingId>_initial` key, which inside Stripe's 24-hour idempotency window
replays the ORIGINAL intent's creation.

While a hold still has a non-member (`requiresSavedPaymentMethod`), the booking page's
owner-only "Save Payment Method" card shows whenever
`savedPaymentMethodForBooking` (`INV-PAY-053`) finds no reusable card on the
booking's own row or its split parent's — the same const that drives the admin
button's will-charge wording — so an abandoned replacement, a retired card, or a
legacy copied card with no SetupIntent puts the form back rather than leaving a
dead end; the "Payment on hold" notice takes its place only once a chargeable
card is on file.

Saved-card auto-charge failure (#3268, `INV-PAY-054`): when the confirm-pending
cron's off-session charge THROWS, the Payment row's state does not move — the
row stays `PENDING` and the capacity claim is released as before — but the
error is now classified before the next run is allowed to try again:

```text
charge throws -> release claim (unchanged)
  retry    (soft decline inside the window, api/rate-limit/idempotency error,
            plain Error, anything unrecognised)
             -> admin alert as before -> same card charged next run
  terminal (Stripe rejects the pm itself; a "do not retry" decline code incl.
            authentication_required, or advice_code do_not_try_again; a soft
            decline still declining two days after the charge first became
            due — the second ~2-day window)
             -> pm detached at Stripe (outside any transaction). Only an
                invalid_request_error refusal is swallowed; any other detach
                failure rethrows -> nothing cleared -> the retry alert instead
             -> Payment.stripePaymentMethodId = null on EVERY row carrying it
                (child AND borrowed-from parent)
             -> PaymentTransaction.paymentMethodId = null on every ledger row
                carrying it (so a reconcile of a row WITHOUT a SetupIntent —
                a split child's — cannot re-stamp it)
             -> both clears and the two notices' owed markers in ONE
                transaction (#5433 PR 4; no advisory lock, as before)
             -> ONE member email (saved-card-charge-failed) + ONE admin alert
                (worded from the release's outcome, #5704: "stays pending" only
                when it handed the booking back; "already paid" or "left as it
                is" when it found the booking paid or cancelled; stuck
                confirmed-unpaid when the release failed),
                each sent after the commit or by a later run's sweep. When the
                release found the booking paid, cancelled or gone (#5727) the
                member email is not sent and its marker is cleared; the admin
                alert still goes, without the line about the member email
             -> next run: split child -> #1967 payment-link path;
                          plain booking -> missing_payment_method (log only)
```

`stripeSetupIntentId` and `stripeCustomerId` are untouched. The PROCESSING /
`requires_action` branch (an intent RETURNED, not thrown) is not part of this.

The same change bounds how `reconcilePaymentAggregates` derives
`Payment.stripePaymentMethodId` from the latest PRIMARY ledger row (the rule is
the last bullet of `INV-PAY-054`): a `Payment` carrying a `stripeSetupIntentId`
keeps its card column untouched by the ledger — the SetupIntent writers and the
retire path own it — so a late `payment_intent.canceled` for an old intent can
no longer null a card the member has just re-saved; without a SetupIntent the
ledger row's pm is followed, except that a Stripe row recording no pm never
nulls a card that is set; an Internet Banking latest PRIMARY still yields null.

### Internet Banking settle from the invoice's cash (#3979)

When Xero reports a booking's PRIMARY invoice paid in cash, the inbound settle
moves the payment `PENDING/FAILED -> SUCCEEDED` and records the receipt at the
cash that invoice collected, not the figure the payment was born with
(`INV-PAY-125`, `settle-from-cash.ts`):

```text
no captured IB PRIMARY row, cash complete, one matched payment, no
  refund-worded modification note applied to the invoice, no folded refund the
  invoice's no-cash notes do not exactly explain, one uncaptured IB PRIMARY
  row, no second instrument
  -> PRIMARY row := invoice cash (reason xero_invoice_paid_cash)
  -> Payment amount / refunded / status := the ledger's projection of the rows
     (cash + other captures; an exactly explained correction fold cleared)
  -> ledger BANK_RECEIPT
any of those not true
  -> stored figure kept -> receipt at it -> marker + unmuteable alert (live booking)
PRIMARY row already captured (a replay)
  -> no amount decided again (an unsent marker's alert is sent again)
cash != bookingAmountOwedCents (INV-PAY-119), beyond what supplementary
  invoices bill (INV-PAY-047)
  -> figure still written -> marker + unmuteable alert
```

The marker is an admin-only `SETTLEMENT_MARKERS` event written in the settle's
transaction; the alert follows the commit and is recorded on it once sent.

A credit note that stops counting writes the same kind of marker under its own
reason (#5561, `INV-PAY-180`):

```text
note voided, taken off the invoice or cut -> refunded total falls, money kept above the booking
  -> total written -> marker in the same transaction (alertSentAt null)
paid cancel, in its transaction
  -> marker still unsent -> cut to what the cancel keeps above the price and its note still leaves on
     this booking's own invoice, or closed at nothing (terminal)
  -> money kept above the price for note cents no marker reported (voided before #5561,
     or while the price covered it) -> marker with all the cancel keeps above the price (alertSentAt null)
marker over 10 minutes old, unsent -> inbound cron rechecks it under the Payment row
  -> money still above the booking and still left by the note (no such limit for a note split
     over another invoice) -> alert at that figure -> alertSentAt set (terminal)
  -> nothing left (note back on the invoice, booking repriced, money refunded)
     -> reason rewritten to the closed one, no alert (terminal)
```

A keep that moves the payment's refunded total and holds it at the
bank-transfer floor (`INV-ADDPAY-021`) writes a second marker in the same
transaction (#5289, `ib_kept_settle_floor_alert`), whose floor alert is owed
until sent:

```text
written (alertClaimedAt null, alertSentAt null)
  -> claimed by one sender (one conditional write on the marker as read:
     unsent, unclaimed or claimed over 10 minutes ago)
     -> sent -> alertSentAt set (terminal)
     -> send failed -> claim given back (alertClaimedAt null)
  -> a sender losing the claim sends nothing
senders: the settle after its commit, a replay of the invoice event, and the
  inbound cron for markers written over 10 minutes ago
```

The cancel arms (a cancelled booking's late cash, the late capacity cancel) size
their credit from the receipt's figure, measure a mixed invoice against its
total less the member's own applied credit, and alert on their own. For an
organisation's booking both raise one hand-back task instead of a credit
(`handBackOrganisationLateCash`, ALP-1111).

A later transfer on that cancelled booking's invoice, a member's or an
organisation's, is owed back by a task of its own (ALP-1117, `INV-PAY-025`,
`oweLaterCashAfterCancel`):

```text
payment settled, no part-payment review
cash = the invoice's cash, less each task closed as never arrived whose recorded payments are all still listed
already dealt with = what was credited or handed back as late, or, when an earlier payment was
  settled by the cancel itself and its receipts prove it, those receipts (ALP-1131, `INV-PAY-184`)
  + what a refund request took from a task put back for less (`requestTook`, ALP-1218)
  + each refund only its Xero credit note records (ALP-1245, `INV-PAY-192`), or, where the receipts answer, only its
    cents above them; the first late transfer itself is sized less the same cents
  PAID event, invoice cash read in full, more than was dealt with
  -> hand-back task OPEN for the excess, key later-cash-hand-back:<payment>:<invoice cash>
     + a further captured PRIMARY row for what the rows lack (reason xero_invoice_later_cash)
     + ledger REFUND_OBLIGATION, and an alert after commit
     + after a task closed as never arrived, the key ends :after:<the one closed last>, or, when a task also closed
       as never arrived holds that key, :after:<the holder>
     + after one closed as never arrived, a holder of that key whose recorded payments are no longer all listed, or
       that was raised before the latest such close whose payments are no longer all listed, or are not known, gives
       :changed:<the holder>: the total came round again as other money
  same cash total again -> nothing, whatever that task's status: with no task closed as never arrived, even when the
     payments changed; after one, while the holder's payments are all still listed and it was raised since the latest such close whose payments are
     no longer all listed, or are not known
  cash not read in full, or no more than was handled -> nothing
  settled by the cancel, not proved by the receipts, more cash than they hold
  -> no task; a notice marker (`ib_late_cash_unproved`), one per payment, invoice and rising cash total
  cash that rests on a task closed as raised in error, and one of that task's payments is gone or none was recorded
  -> no task for that part; the same marker under its second reason, once until the invoice lists a payment
     no notice listed (or, unlisted, a higher total)
  such a refund took some of the new cash, or one cannot be proved
  -> the task for what is left (not proved: at most the new cash), or none; the same marker under its third reason,
     once per payment, reason and cents
```

**A late transfer's task closed as "The money never arrived"** (ALP-1136,
`INV-PAY-188`):

```text
hand-back task OPEN -> DISMISSED, outcome RAISED_IN_ERROR, neverArrivedReceiptCents = its receipt's cents (0 if it wrote none)
  receipt SUCCEEDED at its cents -> SUCCEEDED at 0 (reason xero_invoice_cash_never_arrived:<reason before>)
  payment and journal recounted, refund debt withdrawn
  in the same transaction, when the task recorded its payments: a XeroInboundEvent RECEIVED for the invoice
  after the commit: that event run at once; left RECEIVED or FAILED, the inbound job takes it
DISMISSED -> OPEN: receipt back at its cents and reason, column cleared, debt restored
  refused when another task may hold its money (`mayHoldMoneyOf`): one raised while this one stood closed so that does
  not list every payment this one recorded (one that lists them all was sized with the mistake taken off, so both stand)
OPEN -> COMPLETED (Mark paid, or an imported booking's credit) of a late transfer's task: refused when an older server
  put another on the payment back and settled it (`settledByOlderServer`: COMPLETED, or DISMISSED another way, with
  neverArrivedReceiptCents still set) and this one may hold its money (`tasksThatMayHoldMoneyOf`, which the settle
  asks too): by the rule above, or raised since beside one that may. Not refused where that one had itself been closed
  as never arrived by then, or where this one lists every payment the settled task recorded. Tasks an older server
  raised are left out of both: they were sized with the settled task counted
```

A server on the release before does not know this close. What it can leave, and
how each is read, is in `late-cash-older-server.ts` and the migration's row in
`BLUE_GREEN_MIGRATION_SAFETY.tsv`: a task that still holds
`neverArrivedReceiptCents` is read by its dismissal and reopen audit entries, so
one put back there counts as dealt with however that server left it, unless a
task this release raised in its place may hold the same money.

That marker keeps the highest total an earlier one told of for the invoice. Its
email is owed until sent, by the same claim, senders and retry as the floor alert
above (`owed-marker-alerts.ts`), but a failed send keeps its claim, so tries are at
least 10 minutes apart. It stops after three sends that reached nobody and then
shows on Stuck states, as the settlement figure alert does (#4446).

An invoice-correction note refunds nothing (`INV-PAY-126`): a $300 invoice
corrected by $100 and paid $200 settles as $200 paid, $0 refunded, and
`reconcilePaymentAggregates` keeps it. Against a receipt recorded at the stored
figure (settled before #3979, or kept) the correction still counts, so the net
stays the cash, and the refunded-total repair finds a bank-transfer payment's
modification notes by its invoice, so a later note's recount never drops one.
Nor does `reconcilePaymentAggregates` (ALP-1068): no row carries the correction,
so on a paid bank transfer it adds the corrections the links count to the rows'
refunds, up to the payment's amount. A card ask, a card payment, a bank
hand-back or an undone refund note therefore changes the total by its own amount
only. Once the booking is CANCELLED it adds nothing beside the rows, because the
correction is on them by then (`foldMirrorRefundIntoLedger`): the paid cancel, a
group cancel's child refund, the cancel of a transfer already refunded in full,
and cash settled for an organisation's booking, already cancelled or cancelled
by that settle for want of beds, each put it there. The total is still never
below what the links count in all: $300 of notes on $250 of rows stores $300. No
other status does that, COMPLETED and BUMPED included
(`ROWS_CARRY_THE_CORRECTION`, which a new booking status must be added to).
The repair writes through a claim on the row it read (status, totals and
`updatedAt`, which the settle touches at every transition), re-runs once from
scratch when it loses that claim, and never un-refunds a payment whose PRIMARY
rows show nothing captured to `SUCCEEDED`. A receipt counts a correction only
while it carries a reason it was born with; a part payment recognised at cancel
is cash-sized.
Settles before #3979 are listed by `pnpm run payments:audit-ib-settled-cash`,
never rewritten.

### Manual mark-paid (cash / off-Xero bank transfer), B5 #2262

A finance:edit admin action that settles a booking's payment for money the app
never saw. It is a SIBLING ENTRY POINT into the one settlement body, so the
booking-side transition is the ordinary settlement one:

```text
Booking: PAYMENT_PENDING | CONFIRMED | PENDING | DRAFT -> PAID
Payment: PENDING/PROCESSING/FAILED -> SUCCEEDED, source coerced to
  INTERNET_BANKING, provenance columns written (manuallyMarkedPaidAt / By /
  note / manuallyMarkedPaidPreviousStatus). FAILED is a legitimate settle-from
  status — a declined/expired card attempt is exactly the case an admin
  remedies with cash — and the fenced write carries this status set as a WHERE
  condition, so an already-SUCCEEDED or refund-bearing payment can never be
  clobbered to a manual settlement.
PaymentTransaction: an INTERNET_BANKING PRIMARY row with NO Stripe intent id,
  reason "manual_mark_paid", -> SUCCEEDED
```

#2397 — an OUTSTANDING upward-modification delta on the same booking. The admin
is asked whether the cash covers it (no default, and the answer is part of the
settle's contract). The delta is a SLICE of the amount owing — an upward
modification raised `finalPriceCents` by the same amount it recorded as the
extra — so the PRIMARY transaction is the booking's worth BEFORE the change
under **both** answers, and the answer decides what sits beside it:

```text
covered:
  Payment: amountCents = finalPriceCents - credit
           additionalPaymentStatus PENDING|FAILED|null -> "SUCCEEDED"
           (re-asserted in the fenced write on the exact additionalAmountCents)
  PaymentTransaction: PRIMARY = (finalPriceCents - credit - delta), plus an
    INTERNET_BANKING ADDITIONAL row with NO Stripe intent id, reason
    "manual_mark_paid_additional", -> SUCCEEDED. The two sum to amountCents:
    the cash is SPLIT, never doubled.
  AuditLog: a second row, "booking-payment.manual-payment.additional-settled",
    which is what puts the extra on the booking-history timeline

NOT covered (owner decision, 31 Jul 2026 — record what was handed over):
  Payment: amountCents = finalPriceCents - credit - delta
           additional* columns UNTOUCHED, so the delta is still owed and still
           chased
  PaymentTransaction: PRIMARY = (finalPriceCents - credit - delta). No
    ADDITIONAL row.
```

The generalised ledger mirror, which holds for both answers (and already held
for a card-settled booking carrying an uncollected addition):

```text
amountCents + creditAppliedCents + (uncollected addition) = finalPriceCents
```

It is not asserted at runtime inside the settle — the settled figure is defined
as the left-hand side, so any in-transaction check is a tautology. It is upheld
by construction (the two rows are a split of one figure), by the fenced write's
WHERE clauses, and after the fact by the booking-ledger census
(`pnpm run booking-ledger:census`, `INV-MONEY-037`); see
`docs/DOMAIN_INVARIANTS.md` for the full statement.

Stripe-intent hygiene differs by answer. Both answers enqueue a durable
CANCEL_PAYMENT_INTENT for every live Stripe intent on the payment, EXCEPT that
a NOT-covered answer spares the payment's current `additionalPaymentIntentId`:
that extra is still owed, and that intent is the member's only self-service way
to pay it. Superseded addition intents are still cancelled, and the covered
answer cancels the addition's intent like any other.

On the reversal, the reversed amount is the figure that was written. A covered
extra goes back to owing: the ADDITIONAL row SUCCEEDED -> FAILED (reason
"manual_mark_paid_additional_reversed") and `additionalPaymentStatus` is restored
by a guarded claim matching exactly the amount and status the settle recorded. A
not-covered settle left the extra owing throughout, so there is nothing to
restore.

Refused (409, nothing written) when the booking is already PAID, is not in a
payable status, participates in a group settlement, has ANY Xero invoice
evidence including a queued mint, carries any refund history
(`refundedAmountCents > 0`), is in a payment status OUTSIDE
PENDING/PROCESSING/FAILED — i.e. has already taken money, refused at read time
since #2397 with a message that says so rather than at the fence with
"changed while you were recording it" — owes nothing, no longer fits the lodge, when
the amount owing moved since the admin's dialog rendered, or (#2397) when the
outstanding extra moved, appeared, or vanished since it did — including when an
answer arrives for an extra that no longer exists, when an extra exists and no
answer was given, when the extra is larger than the whole amount owing (either
answer), and when a "not covered" answer would leave nothing to record because
the extra IS the whole amount owing.

Reversal (`direction: "unpaid"`), permitted only while nothing has happened
that it could not undo:

```text
Booking: PAID -> manuallyMarkedPaidPreviousStatus
  …except a stored DRAFT, which restores as PAYMENT_PENDING (the PAID claim
  cleared draftExpiresAt, so a restored DRAFT would never expire)
Payment: SUCCEEDED -> PENDING, provenance cleared, source left as-is; a
  restored CONFIRMED internet-banking hold deadline is CLEARED
PaymentTransaction (the manual PRIMARY row): SUCCEEDED -> FAILED,
  reason "manual_mark_paid_reversed" — history, never deleted, and never
  resurrected by a later re-mark (the mint predicate skips FAILED rows)
PaymentTransaction (the manual ADDITIONAL row, when the settle covered the
  extra): SUCCEEDED -> FAILED, reason "manual_mark_paid_additional_reversed".
  When the extra goes back to owing and an open card ask for it stands that
  the reversal does not keep cancelled, the row is
  also stamped `withdrawnAt` and `additionalPaymentIntentId` is put back to
  that ask (#4355): the mirror reads past the stamped row, so a capture of the
  ask reads SUCCEEDED. With no such ask the row stays the mirror's anchor.
PaymentRecoveryOperation (every CANCEL_PAYMENT_INTENT /
  REFUND_SUPERSEDED_PAYMENT not yet SUCCEEDED — PENDING, PROCESSING or
  FAILED, retrying or exhausted (#4320) — on a live card intent the restored
  booking can still be paid with):
  DELETED, inside the reversal's transaction — not flipped to a terminal
  status, because every webhook-side liveness predicate keys on
  `status != SUCCEEDED` and a FAILED "closed" row would still hand a
  post-reversal capture to the superseded-refund machinery. The deleted rows'
  full content is preserved on the reversal's AuditLog entry.
PaymentRecoveryOperation (the cancellation of a stale intent, or of one the
  settle found already queued): KEPT, or queued afresh as PENDING where the
  intent had none — it goes on to cancel the intent, or hand its capture to
  the superseded refund. One the runner will not finish (given up at the
  attempt ceiling, or PROCESSING on its last attempt) is RE-ARMED: PENDING,
  attempts 0, due now.
```

Which intents stay cancelled is derived from the restored booking, never
remembered (#4320): the cancel key is shared, so an edit on the PAID booking,
an additional ask's supersede or the `/pay` link's supersede can share the very
row the settle minted, and a settle recorded before #4320 kept no list. The
reversal re-applies the supersede rules — a PRIMARY intent not at the amount the
booking owes (`readBookingAmountOwed`, #1161), a saved-card charge attempt not
at the booking's worth (`bookingWorthCents`: what the cron charges, and what
the capture path accepts), an ADDITIONAL intent that is not the live ask
(`additionalPaymentIntentId`, #3340) — and keeps those intents cancelled. A
settle that covered the extra minted a newer cash ADDITIONAL row, so any
rebuild of the mirror since nulls that pointer; when the reversal puts the
extra back to owing, the live ask is the newest card ask an officer has not
withdrawn, if it asks exactly that extra and its intent is still open
(PENDING or PROCESSING: a FAILED one may be cancelled at Stripe). It also keeps an intent the settle
found already queued (`adoptedCancelPaymentIntentIds` on the mark-paid's audit
row), because a superseded intent is never handed out again (`INV-PAY-138`)
and a wrong-currency supersede (#3567) is not derivable. A settle row without
that list adopts nothing. For every intent left cancelled, a cancellation the
runner will not finish is re-armed, so "still cancelled" is true. A worker
still holding a re-armed row cannot undo it: its failure write is fenced on
the attempt it claimed, which the re-arm reset. Every other live row on a live
card intent is withdrawn; a row on an intent the ledger already retired is
left. The reversal's audit row lists the intents left cancelled
(`stillCancelledPaymentIntentIds`), the rows it re-armed
(`rearmedRecoveryOperationIds`) and the card ask it put the extra back to
(`restoredAdditionalPaymentIntentId`). Each delete is fenced on the same
liveness predicate, so a worker that claims the row meanwhile (FAILED ->
PROCESSING) loses it, and a row a worker finished (SUCCEEDED) is left and not
reported closed.

A member-owed superseded refund is never deleted. The hand-off that creates one
re-claims its cancel row, marks the capture SUCCEEDED and rebuilds the payment
in one transaction under the `Payment` row, which the reversal holds from its
"no settled Stripe transaction" check to its commit: a hand-off that commits
first makes the reversal refuse, and a reversal that commits first leaves the
hand-off nothing to claim, so the capture settles the booking. A worker that
claimed a row before the reversal may still reach Stripe's cancel after it
commits: the member's open tab then fails. The pay step does not mint a fresh
intent: the reversal leaves the payment on internet banking, so both card doors
refuse before reaching Stripe (#4348), and the member pays by bank transfer. No
money moves.

The FAILED row is why #4320 exists: a mark-paid's cancel that met a Stripe
outage waits FAILED to retry, and while the reversal deleted only
PENDING|PROCESSING rows it survived. Once the booking was payable again, the
member's capture of that intent was refunded as superseded and the booking
never settled, or the retry cancelled the intent the member still had open.
Proved on PostgreSQL in `manual-reversal-retrying-cancel.realdb.test.ts`.

Both directions record an `AuditLog` naming the acting admin, and the reversal
records a durable `BookingEvent` — a `CANCELLED` event carrying the
`manual_mark_paid_reversed` discriminator
(`src/lib/manual-settlement-reversal-event.ts`), which the shared narrative
EXCLUDES so a later genuine cancellation is not misdated by it. The same marker
retires every payment event stored before it: no reader of the narrative quotes
or dates a payment by one (ALP-948). The marker commits in the reversal's own
transaction, dated after its locks. Before ALP-948 it was written best effort
after the commit and could be lost, and a payment event is in any case told only
where the payment itself says money was taken (`bookingPaymentTaken`,
`INV-PAY-177`). A reversal whose marker was lost then is read from the payment:
only the reversal clears `Payment.manuallyMarkedPaidAt`, and a settle refuses a
payment that carries it. So with the column null no hand-recorded payment event
(a mark-paid's, a paid import's or a deposit settle's) is told, and with it set
only the last one is (`isHandRecordedPaymentEvent`). One limit: if the later
settle's own event, a best-effort write after its commit, was lost as well, the
first payment's is still told. The event's time is not compared with the stamp
to catch that. A mark-paid's event stored before ALP-948, and a deposit settle's
still, is dated by a second, later clock reading, so if the server's clock was
set back between the two, the comparison would leave a genuine payment untold.
The reciprocal inbound fence records its conflict the same way, under the
`manual_settlement_xero_conflict` discriminator.

### Released-credit card request lifecycle (#4253)

```text
(release row written by the outside-spend converge)
  -> recovery row `credit_release_ask_<releaseId>`        (sweep; off until the writer switch is on;
                                                            earlier releases only behind the backlog switch)
  -> closed, nothing asked    (not a release / ended booking / payment not captured /
                               organiser-settled / invoice paid in Xero / nothing owed /
                               below the card minimum, the last with an officer alert)
  -> waiting                  (an unpaid edit request is open whose invoice would not follow a
                               merge: back to the longest retry interval, no attempt spent, never
                               terminal; officers told once, INV-ADDPAY-051)
  -> ADDITIONAL row PENDING (reason credit_released_outside_app, carries any live ask; an unpaid
                               edit request is MERGED into it, its waiting invoice moved onto it,
                               cause "mixed", INV-ADDPAY-052)
       -> SUCCEEDED by card  -> payment recorded on the booking's invoice (sweep, XeroObjectLink)
       -> FAILED+withdrawn   when Xero shows the invoice PAID (the request alone, or carrying only
                               earlier released credit): card payment cancelled first,
                               bank-cash row written in the same transaction
       -> superseded         by a later ask that carries it (INV-PAY-098): an edit made while
                               the request is unpaid MERGES into one request (cause "mixed"),
                               chased and worded as both
  claim hold lost mid-mint (a stale claim reaped and reclaimed): nothing written; the intent
                               it minted under the release's key is cancelled at Stripe
                               (`abandoned`, best-effort, after the hold's transaction; logged
                               as `reissued-ask.abandoned-intent-cleanup`) only once the
                               reclaiming runner closed the row SUCCEEDED without it and no row
                               or recovery names it, or the row failed for good (#4693); a row
                               still claimable or claimed keeps it: a retry may mint under the
                               same key and get it back (#4652, INV-PAY-120)
  claim hold threw mid-mint (sizing or the merge moved under its locks, or a write failed): nothing
                               written; the intent takes the lost hold's proof before the error
                               reaches the retry, so a row still this attempt's keeps it (logged
                               `left-open`) and one since closed SUCCEEDED without it lets it go
                               (#4676, INV-PAY-120)
  row ends after a hold left its intent: the retry that closes the row with another intent, or
                               the failure that ends it for good, sweeps it - lists the recent
                               intents carrying this release's `creditReleaseId` and cancels each
                               the row does not name, once, by the same proof and owner check,
                               outside every transaction; a bounded scan that stops early settles
                               only what it read (#4693, INV-PAY-120)
  stale close lost (the attempt read nothing owed, then its row was reaped and reclaimed by a runner
                               that minted): its close is fenced on its own claim and matches nothing,
                               so it writes no audit row and alerts nobody; the reclaiming runner's
                               ask is written and closes the row (#4675, INV-PAY-120)
  chase while unpaid (INV-ADDPAY-048): request email now, reminders at 7, 14, 21 and 28
                               days; after the fourth reminder only the officers' queues chase
  reminder withheld for an officer (INV-ADDPAY-051): Xero shows the invoice owing less than the
                               request's released credit, or not open (paid, voided, unapproved),
                               or the request cannot be matched to it (none, a 404, no amount due)
```

`INV-ADDPAY-045`, `INV-ADDPAY-046`, `INV-ADDPAY-048`, `INV-ADDPAY-050`, `INV-ADDPAY-051`, `INV-ADDPAY-052`.

### Deposit settle and balance request lifecycle (#5008)

A sibling of the manual mark-paid above, through the same settlement body and
under the same locks. Nothing calls it yet (#5008 child A): #5005's import is its
first caller, and no balance is written until the release that chases one is
fully deployed.

```text
settleBookingByDeposit (officer's deposit < amount owing; due date from club today to check-in)
  Booking: PAYMENT_PENDING / CONFIRMED / PENDING / DRAFT -> PAID (beds held, as a manual settle)
  Payment: -> SUCCEEDED, INTERNET_BANKING, amountCents = deposit, provenance columns written;
           additionalAmountCents = balance, additionalPaymentStatus PENDING, no intent pointer
  PaymentTransaction PRIMARY: INTERNET_BANKING, reason "deposit_settle", -> SUCCEEDED
           (the settling row; CASH_RECORDED line, R08 receipt applied to the R01 charge)
  PaymentTransaction ADDITIONAL: INTERNET_BANKING, no intent, reason "deposit_balance",
           balanceDueOn = the due date, PENDING (the balance request; posts nothing, R25)
  AuditLog: "booking-payment.deposit.settle"
  BookingEvent (after commit): MEMBER_PAID, or NON_MEMBER_CONFIRMED for a guest's booking,
           for the deposit, reason "deposit_settle"
  refused, nothing written: deposit <= 0 or >= the amount owing; due date in the past or
           after check-in; worth moved; a request already open; any manual-settle refusal
balance request (cause "balance"; an edit folded into it reads "mixed")
  -> never chased by the edit or credit-release chase, never re-sent by the officer's button
  -> part paid while owed (bookingPartPaid); not owed once the booking is cancelled
Record manual payment's reversal: refused for a deposit settle, read from its PRIMARY row's
           reason, so withdrawing or paying the request does not open it
```

Paying the balance (card or officer), its reminders and overdue list, and how a
cancel or edit treats it are #5008 children B and C. `INV-ADDPAY-053`, `INV-PAY-047`.

### Stripe dispute record (#4911)

One `StripeDispute` row per Stripe dispute (chargeback), kept by the four
`charge.dispute.*` webhook events (`INV-PAY-154`). The row's status follows
Stripe's dispute status; the first event to arrive inserts it, whichever it is:

```text
(none) -> OPEN          charge.dispute.created / funds_withdrawn, or any event on an open dispute
OPEN   -> WON           charge.dispute.closed, Stripe status won
OPEN   -> LOST          charge.dispute.closed, Stripe status lost
OPEN   -> CLOSED_OTHER  charge.dispute.closed with no funds taken (warning_closed, prevented)
(none) -> WON / LOST / CLOSED_OTHER   a closed event arriving first
LOST   -> WON           a newer closed event, Stripe status won (a lost dispute reversed)
```

WON, LOST and CLOSED_OTHER are closed: no event reopens the row, an older
event changes nothing, and a replay changes nothing; only a newer closed event
replaces one closed status with another. `funds_withdrawn` and `funds_reinstated`
add to the row's withdrawn and reinstated cents. OPEN and LOST hold the
payment's captures: no card refund or account credit, and a paid cancel or a
price-lowering edit goes to the treasurer as a hand-back task. WON and
CLOSED_OTHER hold nothing. The opened alert is sent once ever on the first
record, the closed alert once ever on the first closed status, and a third once
ever on LOST -> WON, owed by a marker written in the same transaction as the
status. To verify: `stripe-dispute.test.ts`, `stripe-dispute-edit.realdb.test.ts`.

### Stripe payout head lifecycle (#5069)

One `StripePayout` row per Stripe payout, written only by the
`stripe-balance-evidence` sweep (`stripe-balance-evidence-sync.ts`). It holds
Stripe's status; the sweep moves it only forward:

```text
(none)     -> any status  first read: inserted as Stripe sends it
PENDING    -> IN_TRANSIT -> PAID
PENDING / IN_TRANSIT / PAID -> FAILED     the bank returned it (a payout_failure transaction)
PENDING / IN_TRANSIT        -> CANCELED   Stripe cancelled it
```

FAILED and CANCELED are final. A read of an earlier status than the one stored
changes nothing. Each move is an `updateMany` claimed on the status the sweep
read; a claim another sweep won first matches nothing and has no side effect. A
status the schema does not know is not stored. The sweep re-reads every head
still PENDING or IN_TRANSIT, and any payout a failure or cancel transaction
names, each run; one Stripe says it does not have for the current key (the
club changed its Stripe account, or moved from test to live) is left as stored
and counted in the run's `payoutsNotFound`. The payout's balance transactions are insert-only evidence and
have no lifecycle. To verify: `stripe-balance-evidence-sync.test.ts`,
`stripe-balance-evidence-sync.realdb.test.ts`.

### Manual refund task lifecycle (#2262)

```text
OPEN -> COMPLETED   (finance:edit; writes the local refund allocation and a
                     REFUNDED BookingEvent — the ONLY moment the ledger says
                     the money went back)
OPEN -> DISMISSED   (finance:edit; requires a note; moves no money. #5355:
                     a real bank or cash hand-back the journal holds as a
                     debt is dismissed only with a reason, "the member
                     declined, so the club keeps it" (CLUB_KEEPS; on an
                     approved appeal's, "the member declined it", #5740) or
                     "raised in error" (RAISED_IN_ERROR), written as
                     `dismissalOutcome` in the claim; a card shortfall's
                     part to check dismisses as before; see below)
OPEN -> COMPLETED   (#5355: the same hand-back's "already paid another way",
                     which is Mark paid back's completion, unchanged)
OPEN -> OPEN        (#5355: the same hand-back's "not now": a status-guarded
                     write of `setAsideAt`, `setAsideNote` and
                     `setAsideByMemberId` only; no money, no lock, audited
                     as `booking-payment.manual-refund-task.set-aside`)
OPEN -> DISMISSED   (#2700: the Stripe webhook, with NO acting member at all —
                     `completedByMemberId` stays null and no operator note is
                     required. Fires only on a task raised by the deleted-booking
                     modification-payment path, matched on that exact payment
                     intent, when `handleCancelledBookingAdditionalPaymentSucceeded`
                     has already refunded the capture, so the task's question is
                     answered. Status-fenced on OPEN, so a replay or an operator
                     who got there first claims nothing. Moves no money —
                     COMPLETED here would write a SECOND refund allocation for
                     one refund. See `INV-ADDPAY-058`.)
OPEN -> COMPLETED   (#3030: the same finance:edit close, but the amount arrives
                     WITH it. An `EDIT_FINANCIAL_REVIEW` task can be OPEN with
                     `amountCents` NULL - genuinely unknown, never a magic zero -
                     and the admin's confirmed non-negative integer cents is
                     written inside the SAME status-fenced claim as the status,
                     so a confirmation can no more apply twice than a status can.
                     An OPEN task MAY already carry an amount - see the note
                     below - and this arm still requires a human to confirm one.
                     A note is REQUIRED on this arm, because the admin is pricing
                     real money from evidence. ZERO IS REFUSED: a completion at
                     $0.00 would record a refund the club did not make, and
                     "reviewed, nothing is due" is DISMISSED. A task with
                     `paymentId` NULL is not automatically a credit-only one
                     since #3194: that column records the booking's captured
                     money AT RAISE TIME and nothing backfills it, so the
                     completion re-reads the BOOKING's own payment and routes on
                     that. A completion that genuinely finds no captured money
                     writes no refund allocation AND no REFUNDED booking event -
                     there is nothing to allocate against and nothing moved. Where the confirmed figure differs
                     from one the task already carried, that is the audited
                     amendment of owner decision D2 and `raisedAmountCents` keeps
                     what it was raised with; on a legacy kind a differing figure
                     is refused as a stale screen instead.)
OPEN -> COMPLETED   (#3032: and the confirmed amount now MOVES, down whichever of
                     the three existing settlement paths the booking's payment
                     says it belongs to - a canonical Stripe refund for a card
                     payment, made AFTER the commit; the local ledger allocation
                     for an internet-banking hand-back; or account credit through
                     `createBookingModificationCredit` where nothing was captured.
                     #3194: "the booking's payment" is read AT COMPLETION when
                     the task carries no payment id of its own, through the same
                     captured-and-settled gate the raise sites use - so a member
                     who pays after their edit was parked is refunded to the card
                     they paid with instead of being handed club credit they
                     never asked for. Where the task DOES carry a payment id that
                     id still decides, so every existing cap and refusal is
                     reached exactly as before.
                     The route is chosen and every refusal raised BEFORE the
                     status claim, so a refused completion leaves the task OPEN
                     with nothing half-applied. THREE refusals are possible: no
                     `BookingModification` anchor to settle against; an anchor
                     whose credit key is already taken - owner decision D-3032-1's
                     obliged edge case, refused rather than reaching an untyped
                     throw inside the credit writer; and a card amount larger than
                     the booking's captured Stripe total, measured off the
                     captured transactions rather than the `Payment.source`
                     column, whose schema default would otherwise send a
                     hand-settled booking down the card path. The member-facing
                     event follows the money: REFUNDED only once Stripe returned a
                     refund id, CREDITED where account credit was issued. The card
                     route persists its refund DEBT - the frozen per-transaction
                     slices and a TASK-scoped Stripe key prefix - inside the same
                     transaction as the claim, before any provider call, so a
                     crash in the commit-to-Stripe window is replayed by the
                     recovery cron rather than lost. The prefix and the recovery
                     operation are keyed to the TASK and not to the
                     `BookingModification`, because ONE BOOKING can hold two
                     review tasks against one modification row - before #4317
                     a consent removal exempted from the pending-review fence
                     could raise its own beside an open one. (Until #3498 one
                     EDIT could raise
                     several, one per guest strand; since then it raises one
                     per EDIT, except where the edit moved two or more guests'
                     nights - then one per recorded strand again, because a row
                     holds one amount. `INV-PAY-100`.) A Xero modification
                     credit note for the same amount is queued on the same anchor
                     after the commit, through `queueXeroBookingEditSettlement`.)
OPEN -> COMPLETED   (#5005 child D, `INV-PAY-165`: a cancelled imported
                     booking's own hand-back only, "Give as account credit",
                     finance:edit. Claimed on status OPEN and the amount shown,
                     under lock(1), the booking row, the member's credit ledger
                     and the Payment row; then the refund allocation, the
                     CANCELLATION_REFUND credit and its CREDITED event, the
                     task's `settledAsCreditId`, the journal debt withdrawn and,
                     with Xero on, the account-credit note's outbox row, all in
                     the claim's transaction. A task claimed either way cannot
                     be claimed the other.)
OPEN -> DISMISSED   (#3030: for an `EDIT_FINANCIAL_REVIEW` task this means
                     REVIEWED, AND THIS SYSTEM MOVED NO MONEY for that occurrence
                     - a real decision, which is why it is not the same thing as
                     an unknown amount. The REQUIRED note is what says which
                     decision it was: nothing was owed, or the club settled it
                     outside this task. Both are honest here and neither pretends
                     money moved, which is the property requirement 7 asks for.
                     It writes NO amount at all: putting a zero there would be the
                     magic value this epic exists to remove. #3032: and it takes
                     NO settlement route - no allocation, no credit, no Stripe
                     call, no Xero note and no booking event - so nothing
                     downstream can read a dismissal as money having moved.)
DISMISSED -> OPEN   (#3498, owner decision D2: an officer with finance:edit puts
                     a dismissal back on the queue. A dismissal is a DECISION and
                     a decision can be wrong; a COMPLETED row is a MOVEMENT and
                     stays terminal, refused by status before anything is
                     claimed, because its money settled against an anchor that
                     can only pay out once. A dismissal with NO
                     `completedByMemberId` is refused as well - those are the
                     webhook's own arm above, recording a capture Stripe had
                     already refunded, so putting one in the hand-settle queue
                     would invite a second refund. The transition is the same
                     status-fenced conditional update as every arm above, in the
                     other direction; it takes and pays no money and calls no
                     provider, but it undoes the journal record its dismissal
                     posted: a withdrawn hand-back debt is restored (#5197,
                     #5480) and a "club keeps" close-out is reversed (#5355;
                     see "a real bank or cash hand-back's Dismiss asks why"
                     below). It
                     clears `completedAt` and `completedByMemberId` and leaves the
                     dismissal's own `note` exactly as it was written. A note is
                     REQUIRED and goes to the audit entry
                     `booking-payment.manual-refund-task.reopen`, which carries
                     who dismissed the row, when, and what they said - the claim
                     clears all three off the row, so that entry is the only
                     place they survive. Everything the OPEN status governs
                     re-arms with it. See `INV-PAY-099`. An edit's and an
                     appeal's hand-back reopen only within the cash still
                     free; an edit's counts the card refunds the payment
                     still owes as spent (ALP-1004). A cancellation's own (ALP-907; owner decision,
                     18 Dec 2026) is measured as an appeal's approval measures
                     it (`INV-PAY-118`) and, past that, goes back to OPEN for
                     the cash still free: the claim lowers `amountCents` and
                     `raisedAmountCents` by the same cents, the restored debt
                     is the reduced amount, and the audit entry carries
                     `dismissedAmountCents`, `reopenedAmountCents` and
                     `requestTook`: which approved refund requests took the
                     lowered part, each cent of one recorded once across the
                     payment's tasks. It names no cent that paid another task
                     closed before the request was approved, or last put back,
                     and none already recorded for an earlier request that was
                     closed by then. Nor does it name what an earlier put-back
                     left unnamed once a later transfer's task was raised at or
                     after that put-back: that task owes those cents again. It
                     names none for a task that had been
                     closed because its money never arrived (ALP-1218). Later cash counts it as
                     dealt with, even once the request is closed, paid or not:
                     what is still owed then goes through a further refund
                     appeal (`INV-PAY-188`). It is refused only with no cash free, or
                     at the late-win door, which never reopens for less. Since #4343 an
                     `EDIT_FINANCIAL_REVIEW` is refused on this arm, before the
                     claim, and nothing is written: officer edit reviews are
                     retired. Remaining OPEN rows of that kind are settled or
                     closed by `bookings:edit-review-cleanup`. Every other kind
                     still uses this arm. A completion stays terminal.)
OPEN -> DISMISSED   (#3643, owner decision 28 Sep 2026: the ONLY close of a
                     part-payment review - a `CANCELLED_BOOKING_HAND_BACK`
                     marked by `partPaymentReviewPaymentId`, raised with no
                     amount and no `paymentId` inside an officer's DECISION 2
                     unpaid-cancel claim, one per payment in any status.
                     COMPLETED is refused at the door and unrepresentable in the
                     database (`ManualRefundTask_part_payment_review_shape` with
                     `ManualRefundTask_completed_amount_present`): the payment is
                     settled in Xero, not here. The dismissal quiets the Xero
                     repair tool's manual-review finding for the booking, and a
                     reopen re-arms it. It takes `pg_advisory_xact_lock(1)`
                     and is refused (409) when the cash noted on the review is
                     not what the officer's screen showed (ALP-1117). See
                     `INV-PAY-107` and `INV-PAY-108`.)
DISMISSED -> OPEN   (#3643, orchestrator decision 3: the inbound Xero sync,
                     when a PAID event arrives for a payment with a
                     part-payment review. It moves no money: it writes onto the
                     review when it learned the invoice was paid and the
                     invoice's cash, and reopens it, fenced on the status and the
                     note it read under `pg_advisory_xact_lock(1)` and audited
                     as a reopen with no actor. Once per cash total: a replay
                     changes nothing, a larger total read in full notes and
                     reopens again (ALP-1117). An OPEN review gets the
                     same note and stays OPEN. An email is attempted,
                     best-effort; the note is the record.
                     See `INV-PAY-108`.)
```

**#3827 (owner decision D-3813-6): an edit's refund hand-back follows this
lifecycle unchanged.** A price reduction on a booking not paid through Stripe
raises the task OPEN, inside the edit's transaction, keyed one per
`BookingModification`; it is completed or dismissed exactly as a cancellation's
hand-back, except that its completion queues no Xero document, because the
edit's own credit note already corrects the invoice, and its `REFUNDED` event
is marked so the narrative never reads it as a cancellation's settlement. While
it is OPEN its amount is cash already promised back: later edits, acceptances
and cancellations refund only what is left, and a DISMISSED one cannot be
reopened past that, nor past a card refund the payment still owes (in flight,
or refused by Stripe; ALP-1004). A by-hand edit review is capped the same way.
See
[`INV-PAY-117`](invariants/payment-and-settlement.md#inv-pay-117).

**#3827 (owner decision D-3813-7): so does an approved refund appeal's.**
Approving a refund request raises the task OPEN for the part of the approved
amount no card refund carries, inside the approval's transaction under
`lock(1)`, keyed one per `RefundRequest`, and nets it as above. Its completion
queues that request's own Xero refund credit note for the amount paid back
(owner decision D-3813-8; the approval queues none for this part), and its
`REFUNDED` event is marked the same way. The cancel came first and never
counted it, so the booking's status never stopped it being DISMISSED; since
#5355 its Dismiss asks why, and since #5740 the member may decline it, which
cancels the refund rather than keeping it (below). See
[`INV-PAY-118`](invariants/payment-and-settlement.md#inv-pay-118).

**#3949 (owner decisions, 15 and 21 Oct 2026): on a joiner the organiser paid
for by Internet Banking, both go back to the organiser.** The same OPEN ->
COMPLETED or DISMISSED transitions, guarded the same way, but COMPLETED records
the refund on the child's payment mirror (REFUNDED or PARTIALLY_REFUNDED) under
`lock(1)` and then the `Payment` row, because that payment holds no captured
transaction to allocate against; the group's settlement row does not move. It
completes on a live child and after the organiser's group cancel alike, so the
edit's task that the cancel netted is paid rather than stranded. A
refund-direction edit financial review on a live child completes the same way,
and so does the hand-back a joiner's own cancel of such a place raises (owner
decision, 22 Oct 2026: the organiser is refunded, never the joiner's credit);
on a cancelled one it is refused, task OPEN. While the organiser's group cancel
is part-way through (the group CANCELLED, this child not yet claimed) a
completion is refused, task OPEN, no edit or appeal raises a new one, and no
edit (adding a guest included) changes the child's price or charges a change
fee, whatever settlement it chose (the change is refused whole), so the
organiser is never paid twice. No Xero
note is queued until #4292: after the commit admins are alerted to credit the
group's invoice by hand. See
[`INV-PAY-137`](invariants/payment-and-settlement.md#inv-pay-137).

**#4162 (owner decision 17 Oct 2026): a bank refund to re-confirm follows it
too, raised by a void.** When Xero voids the credit note of a bank hand-back,
the nightly follow-up (`INV-ADDPAY-042`) takes that refund back out of the
payment's records and inserts ONE new task OPEN - never a reopen: the completed
hand-back stays COMPLETED (#3498) and its ledger line is reversed instead. It is
a `CANCELLED_BOOKING_HAND_BACK` keyed `bank-refund-void:<payment>:<note>` (the
claim, so one per voided note), or `bank-refund-void:<payment>:<note>:<line>`
for each refund a person picks for an unmatched note, netted from refundable cash while OPEN like an
edit's. OPEN -> COMPLETED needs one of two answers (raise a fresh credit note
keyed on the task; or the hand-made note's number, checked in Xero before the
transaction and then tracked), writes the allocation and the `BANK_REFUND` line
as any hand-back's completion does, and writes NO `REFUNDED` event: the money
moved once. OPEN -> DISMISSED is "the club keeps it", with a reason. The
previous app version completes it as an ordinary hand-back.

**#4391 (owner decision 17 Oct 2026): a refund request's own note follows the
same steps.** When Xero voids it, the request's completed hand-back is undone and
one follow-up is inserted OPEN, naming the request in its context
(`refundRequestVoidFollowUp`). The `RefundRequest` itself stays APPROVED. Its
outcome on the appeal list, the member's pages and the held-refund story is read
from the follow-up instead (`readStandingRefundRequestTasks`): OPEN is still
owed, COMPLETED is refunded, DISMISSED is not refunded. Its fresh note is the
request's own, dated as the voided one was; its hand-made note is tracked as the
request's. No switch holds it back. The app version before #4391 finds no context
on it, so it refuses to complete one and can only dismiss it.

**#5678: Undo retirement completes it with its original note** (`INV-PAY-189`).
Finance confirms the organisation and a reason after a fresh sign-in; the
original note must pass the live status, contact, currency, amount and invoice
checks and have no replacement. A follow-up another note's void raised closes
with it only when both notes name one hand-back for one amount, or are one refund
request's; one that may be
the same refund stops the undo if the records cannot hold both. So do open
hand-backs that, with the note, would give back more than was paid, and one
raised, or put back on the queue, since the retirement where the records do not
hold the note's refund (always for a refund request's note; never a booking edit's). A later transfer's
own never does by itself. Internal answer `retirement-undone` uses the
same OPEN -> COMPLETED resolver under `lock(1)`, Payment row, then links.
Refund detail, bank line, total and closure commit together. Several picks
complete in order, the last restoring their shared note; until then each
earlier one takes off the note's "picked in full" marker, so if the undo stops
there its refund is offered to pick again (`partly-picked`). Each completed task's
key gains `#undone:<taskId>`, permitting a later retirement to raise a new item.
The remaining retired links are claimed only while marked and DELETED, then
written live, with the audit row in that transaction; the existing recount
follows outside it, owed on the link until it finishes (`recountOwed`). Retry can
finish partial progress, the recount included. A dismissed item must be returned to the queue first.
Card cash stays refunded; Undo restores note cover, never pays again or creates
a note. A real void can apply afterwards. Report-only bank follow-up does not
disable this explicit Undo.

**#4042: so does a group organiser's, except that it cannot be dismissed.** An
organiser's cancel of a group paid by Internet Banking raises the task OPEN on
the organiser's booking, inside the first per-child claim that books a
joiner's refund, under `lock(1)`, keyed one per settlement; each later claim
sets its total, derived from the joiners the ledger proves refunded, while it
is OPEN (a share booked after it closed raises a supplementary task keyed per
joiner for what nothing covers). It carries no `paymentId`: the cancel
already booked those refunds on the joiners' own payments, so COMPLETED
records only that the officer repaid the organiser and writes no allocation,
ledger line, Xero note or `REFUNDED` event. COMPLETED takes `lock(1)` and
must name the total the screen showed; a missing or grown total is refused. DISMISSED is refused: the
refunds are booked as made, so not repaying is the treasurer's correction.
See
[`INV-PAY-124`](invariants/payment-and-settlement.md#inv-pay-124).

**#4097: so does a card cancellation's refund shortfall.** An own-card cancel
whose frozen card refund plan carries less than the refund due raises up to two
tasks OPEN inside its claim, keyed per booking: the part the payment's non-card
charges hold (owed by bank transfer) and the rest (checked before paying). Each
is a cancellation's own hand-back: completed or dismissed as the cash cancel's,
with no `lock(1)`, except that COMPLETED is refused (409) while the cancel's
card refund recovery is not SUCCEEDED and, for the part to check, while its
bank-transfer sibling is OPEN; it settles on the non-card charges first,
posts its `BANK_REFUND` line on the card payment, which no refund row will
post, and queues one Xero refund note of its own, keyed on the task. Where the
payment's ledger has nothing left to allocate, COMPLETED is refused. For the
part to check the message names DISMISSED, once the officer has confirmed the
card refund reached the member; for the bank-transfer part it says to leave it
open and take money still owed to the treasurer, because its Dismiss asks
why (#5355, below). See
[`INV-PAY-129`](invariants/payment-and-settlement.md#inv-pay-129).
A capacity race whose card refund plan is short of the charge raises the
part to check alone, OPEN inside the void's claim and keyed on the race's
intent (#4154); its COMPLETED is refused while any of the race's own card
refund rows is not SUCCEEDED, and settles only on that intent's own charge.
Where that charge holds too little, the completion first lowers its refunded
total to its refund rows when every guard holds (the owner's guarded
recalculation), else is refused naming the guard (DISMISSED once the card
refund is confirmed, or the treasurer for money still owed). See
[`INV-PAY-135`](invariants/payment-and-settlement.md#inv-pay-135).

**#5355 (owner decisions, 14 and 15 Nov 2026, on #4516): a real bank or cash
hand-back's Dismiss asks why.** A task the member-money journal records as a
hand-back debt, other than a card shortfall's part to check and a disputed card
payment's hand-back (`handBackDismissReasons`: a cash cancellation's, a card
shortfall's bank part, an edit's, an approved appeal's, an organisation's late
cash), is dismissed only with one of four reasons and a note; a late bank
transfer's has a fifth, "The money never arrived" (ALP-1136, `INV-PAY-188`).
"Already paid another way" is OPEN -> COMPLETED exactly as Mark paid back. "The
member declined, so the club keeps it" (only where there is an amount, and never on an
edit's, owner decision Q3) and "raised in error" (not on an
edit's once its booking is cancelled) are OPEN -> DISMISSED: `lock(1)`, the
booking row and the Payment row, then the status-guarded claim writing
`dismissalOutcome` and clearing any set-aside, then the journal posts (a
close-out, unapplied when the journal holds no debt but the booking's R01; or
the debt withdrawn exactly); a lost claim posts nothing. An approved appeal's
that the member declined writes the same `CLUB_KEEPS` but keeps nothing: its
debt is withdrawn whole, its goodwill with it, and nothing is closed out (#5740,
owner decision, 26 Dec 2026). "Not now" is OPEN ->
OPEN, writing only the set-aside columns. A missing reason is refused (400),
task OPEN; a keep whose open debt differs from the task, or a declined appeal's
debt already paid in part, is refused (409).
Every closure claim (Mark paid, Dismiss, the imported booking's credit) clears
the set-aside columns, and a completion clears `dismissalOutcome`.
DISMISSED -> OPEN clears both, and undoes what the dismissal posted: a
close-out is reversed, a withdrawn debt restored.

**An unfinished reopen (#5355 review, blue-green overlap).** An older server's
reopen leaves an OPEN task still carrying `dismissalOutcome`, and a kept
hand-back's close-out live. Every closure door (Mark paid, Dismiss, "not now",
Reduce, the imported booking's credit) checks for that under its own locks
before its claim and rolls back; a separate transaction then finishes the
reopen under the reopen's own order (`lock(1)`, booking row, task re-read, a
kept hand-back's Payment row, or a late transfer's whose receipt is still at 0,
which gets its cents back; ALP-1136), with a claim guarded on OPEN, the
outcome and `neverArrivedReceiptCents` it read: the outcome and set-aside cleared, the close-out reversed, a reopen audit
entry written. A never-arrived task a newer one has replaced goes back to
DISMISSED instead, its debt withdrawn again and its receipt left at 0; it names no
officer as closing it, so no server puts it back again. The door then runs once
more; if it finds another, the officer is asked to refresh and try again (409). See
[`INV-PAY-175`](invariants/payment-and-settlement.md#inv-pay-175). Every other
kind keeps its dismissal.

**A card shortfall's part to check keeps its dismissal** (a capacity race's
too), for an officer who has confirmed the card refund reached the member. **So
does a disputed card payment's hand-back, a cancellation's (#5061) or a
dispute-held edit's (#5151), once the LOST disputes on its own payment cover its
amount** (owner decisions, 15 and 18 Nov 2026; lost cents go once across the
payment's hand-backs, oldest open task first, `INV-PAY-157`; a
group settlement's dispute filed on the organiser's booking never counts): the cardholder already
has that money back through their bank. While a dispute is open, if the lost
cents cover less, or if it was won or closed with no funds taken, OPEN ->
DISMISSED is refused with a 409 saying which, writing nothing. Either dismissal
takes `lock(1)`, the booking row and the Payment row before its claim (a
disputed hand-back re-reads its disputes only then), and after a won claim
withdraws its R05 exactly, so raising and
dismissing it leaves the journal as it was. The queue asks the same rule
(`journalHandBackDismissal`) with the same dispute read.

**OPEN -> OPEN, reduced by a dispute lost for part of it** (owner decision,
15 Nov 2026, #4516). A disputed card payment's hand-back whose lost disputes,
on its own payment, cover a positive amount less than what is still owed can
be reduced by exactly the lost cents not yet applied (applied = raised less
still owed). Same locks and re-read as the dismissal, then a status- and
amount-guarded claim that writes the smaller `amountCents` (`raisedAmountCents`
keeps the original); the journal then withdraws exactly that part of the R05,
paying it, and an audit row records was, reduced by, still owed and the lost
disputes counted. The confirmed amount and reduction must still be the
server's, so a second click, a replay or a dispute recorded since writes
nothing. Every reader of the task's amount (Refunds owed, the netting, Mark
paid, its Xero note) reads the reduced figure. Once the lost disputes cover
the rest, OPEN -> DISMISSED withdraws the debt's open rest. OPEN -> COMPLETED
is refused while lost cents are unapplied (reduce first, or, beside a dispute
still open on the same payment, wait for it) or cover it all (dismiss
instead), read under `lock(1)` and the booking row, so the lost part
is never paid twice. A legacy row with no `raisedAmountCents` records its
original with the first reduction. A Stripe late win after a reduction leaves
it reduced: the won-after-loss alert names the cents now owed again (#5197).

**#5197: DISMISSED -> OPEN by a late win.** When Stripe reports WON a dispute
recorded LOST, the webhook (after the WON commit, while its alert is unsent)
puts each dispute-loss hand-back the loss dismissed back OPEN, newest first,
as far as the lost cents still recorded no longer cover what the payment's
hand-backs applied (`lateWinOwedAgain`). The officer's reopen rules apply,
with no actor (origin `STRIPE`), and the claim also posts the task's R05 again:
a whole R05 the dismissal reversed is posted at its chain's next key, a
reduced task's rest withdrawal is reversed exactly (`restoreHandBackObligation`),
so the journal owes what the task does. An officer's reopen of any journal
hand-back (a part to check too, #5480) restores it the same way, and dismissing
it again withdraws it again. An officer's reopen for less (ALP-907, a
cancellation's own past the cash still free) restores the debt at the reduced
amount; where the restore put back more (a kept hand-back's reversed close-out,
or a rest beside a lost-dispute reduction), `lowerReopenedHandBackObligation`
withdraws the excess, once per reopen, so the journal owes what the task does.
The late win itself never reopens for less: it leaves that task DISMISSED and
the alert says an officer's reopen puts it back for the smaller amount.
A refused or timed-out reopen leaves it DISMISSED and the alert names it. An
edit's hand-back dismissed on a cancelled booking (only a lost dispute allows
it; the dismissal's audit row records the booking's status) with no
cancellation since is spared the after-cancel reopen refusal; one dismissed
before the cancellation is refused, and the alert says the cancellation
counted it. Passing that timing check is not enough: if the card refunds the
payment still owes (an appeal approved since, its refund in flight or refused
by Stripe) leave less free than the task's amount, it stays DISMISSED and the
reopen is refused (ALP-1004).

**#3498: and one of the two terminal states is no longer terminal.** A DISMISSED
row can be put back OPEN by an officer, which is the arm above; a COMPLETED row
cannot. Nothing about the RAISE changed with it - the raise still never reopens,
amends or re-keys a settled row, and the recurrence walk below is untouched -
because reopening is an officer's own audited act rather than something a later
edit does.

**#3030/#3166: terminal is terminal FOR THE ROW, and for nothing after it.** An
`EDIT_FINANCIAL_REVIEW` task carries an `occurrenceKey` - the identity of the
structural edit that raised it. A REPLAY of that edit finds the existing row and
raises nothing; a COMPLETED or DISMISSED row is not a replay's answer at all, and
since #3166 it no longer suppresses the next occurrence of the same identity -
that raise takes a `#n` recurrence key of its own and the settled row is left
untouched. An earlier revision of this paragraph said a replay raises nothing
"whatever state it has reached", which is the pre-#3166 rule and the money it
lost. Where the key is minted, what counts as
"the same structural edit", what separates a replay from a new edit of the same
shape, and which database constraints hold the rules up are
stated once, in [`INV-PAY-051`](invariants/payment-and-settlement.md#inv-pay-051)
- not restated here, because one rule with three homes is one rename away from
two of them lying.

**#3030: an OPEN task MAY carry an amount, and that is a defined state.** The
raise accepts `raisedAmountCents`, which is written to both `amountCents` and
`raisedAmountCents` at creation, so a `priced-but-still-OPEN` row is legal. It
means *the edit could prove a figure and a human has not yet confirmed it* - not
that anything has been decided and not that any money may move. Nothing moves
until a COMPLETED transition, whatever the row already holds. The ordinary case
remains `amountCents` NULL: genuinely unknown, and never a zero standing in for
it.

**Where a terminal row is read, and the #2750 decision behind it.** Both
terminal states are terminal for the row, not for the operator: the finance
queue on `/admin/payments` shows OPEN rows as work to settle, and since #2750
also shows the webhook-closed rows above as a read-only **"Refunded
automatically — nothing to pay back"** card, bounded to the last
`AUTOMATIC_REFUND_NOTICE_WINDOW_DAYS` (30) by `completedAt`. Before that, the
webhook's own close took the row off the only screen it ever appeared on, so that
durable record of an automatic refund was visible only to somebody who thought to
query the table.

**That card is complete for BOTH late-capture paths since #2760 then #2773, and it
used not to be.** As #2750 shipped it
the task had a single creator — the confirm-modification-payment endpoint — so a row
existed only on the ordering where the member's browser got there before the webhook
did. Webhook first (the healthy case), a member who closes the tab after paying, and
the interleaved ordering the raise's own refund fence declines all refunded the
capture and left nothing for the close to claim, and the raise never fired at all
for a booking that is CANCELLED but not deleted. The webhook now writes the
DISMISSED row itself when its OPEN-fenced close claims nothing, for both
populations (`recordAutomaticCancelledBookingRefundTask`, #2760 — owner decision
10 Aug 2026). #2773 then routed the SIBLING handler for a booking's OWN payment,
`handleCancelledBookingPaymentSucceeded`, through the same writer, so every
automatic refund of a late capture inside the card's window is on the card — an
orchestrator decision the owner has not ruled on, reversible, with the authority
line under `INV-ADDPAY-039`. The two are stated as separate sentences on purpose:
a real owner decision and an unruled one sitting inside one clause is what made
this branch's fabricated attribution credible in the first place. The card groups the deleted rows apart from the merely cancelled ones so
normal operation cannot bury the interesting case. What is still bounded is the
window, not the record: the row and the
`booking.payment.refunded_after_cancellation` audit entry are permanent.

**Both handlers share ONE implementation of the epilogue**
(`src/lib/cancelled-booking-late-capture.ts`): one record writer, one post-refund
`deletedAt` re-read, one alert decision. Four `reason` sentences exist, one per
(capture kind, population), because the sentence is stored on the row and printed on
the card — calling a booking's own payment a "booking modification payment" would
print an operator-facing falsehood.

**Two exceptions in `INV-ADDPAY-061` remain, and a reader of this diagram should not
assume them away.** An operator who resolves the `OPEN` task by hand before the
refund lands leaves a row that matches neither the close nor the card's filter, so
that refund reaches no card and is named only at WARN — the carve-out #2774 D1 keeps,
an orchestrator decision the owner has not ruled on (authority line under
`INV-ADDPAY-039`). And if the record write itself fails, the `critical`
`booking.payment.auto_refund_record_failed` audit entry names it and, since #4149,
the handler still writes the refund entry (marked `recordLost`) and sends the
alert, then answers 500: Stripe's redelivery (or the nightly self-heal, before it
raises any card note) writes the missing row once - closing a still-`OPEN` #2700
task - with a `booking.payment.auto_refund_record_recovered` entry, and sends
the alert again, because the first read its recipients from the database that
had just failed: a duplicate, never a silence (#2761;
`late-capture-record-recovery.ts`). A `charge.refunded` arriving before that row
queues no generic card note (#4170).

**AND SINCE #2774 ONE THING CAN STOP THE REFUND ITSELF (`INV-ADDPAY-039`).** If a
`ManualRefundTask` for the capture is already `COMPLETED`, an operator has paid the
member back by hand and `applyLocalRefundAllocation` wrote the allocation — so
Stripe's refund on top of it pays the member twice. The refund is withheld before it
is made, a `critical` `booking.payment.late_capture_refund_withheld` row is written
(`outcome: "blocked"`, never `refunded_after_cancellation`, which would claim a
refund that did not happen), and the club is alerted that the money did NOT go.
`DISMISSED` must NOT block: no allocation exists, so blocking would leave the club
holding the member's captured funds. A hand-completion landing DURING the refund is
not preventable without holding `pg_advisory_xact_lock(1)` across a Stripe call, so
it is detected afterwards instead and reported as
`booking.payment.late_capture_double_refund_suspected`.

#2750 asked whether the #1350 automatic refund should instead be **gated**,
leaving the task OPEN so a person decides. It was not, and the reasoning is
recorded rather than assumed: the member's money returning is the safe direction
when nobody is watching, gating it means the club holds a member's money until
somebody acts, and it would put a new condition on a Critical webhook money
path. The club is already emailed the moment it happens —
`handleCancelledBookingAdditionalPaymentSucceeded` has always mailed an admin alert
on this path, naming the amount and the auto-refund, and since #2761 that mail has
its own accurate subject (`INV-ADDPAY-038`) and cannot be muted (`INV-ADDPAY-065`); since #2773 the
primary handler sends the same mail instead of the generic muteable "Payment Failed"
one — so what was missing was somewhere to look afterwards, not a notification.
Exactly one notification per event still holds across all three outcomes: the
auto-refund alert, the withheld-refund alert, or the possible-double-payment
alert, never two of them. The card
carries no controls — there is no decision left, and "Mark paid back" on such a
row would write a second refund allocation — and its copy names the one thing an
operator may still have to do: if the deletion rather than the payment was the
mistake, the booking has to be made again and the member charged again, because
the refund has already gone out. The rows it shows are defined once, in
`automaticallyRefundedManualRefundTaskFilter` (`INV-ADDPAY-064`), which the
route uses rather than restating; an operator's own dismissal never appears
there.

There are FOUR creators, and only the first, second and fourth ever make an OPEN row:

- Created atomically with the CANCELLED claim when a **cash-settled** booking is
  cancelled with a non-zero policy refund. A zero-refund outcome creates no task.
- Created by `confirm-modification-payment` when a **card** modification payment
  is captured against a booking the club has already soft-deleted (#2700,
  `INV-ADDPAY-036`): the capture is recorded rather than refused, and an OPEN
  task asks a person to decide. Raised under `pg_advisory_xact_lock(1)`,
  idempotent on the payment intent, and fenced against a refund that already
  happened (`INV-ADDPAY-057`), so it is never raised for money Stripe has
  already returned.
- Created **already DISMISSED** by the Stripe webhook when it auto-refunds a late
  capture on a cancelled booking and its OPEN-fenced close claims nothing (#2760,
  `INV-ADDPAY-037`), from EITHER late-capture handler since #2773. Never OPEN (`INV-ADDPAY-059`) —
  there is no work, and completing such a row throws out of
  `applyLocalRefundAllocation` — and never `COMPLETED`, which would write a second
  refund allocation for one refund. Both populations and both capture kinds, each
  storing its own `reason` sentence; every lookup matches all four sentences, so a
  deletion landing between two Stripe deliveries cannot produce two rows and a
  future writer cannot key on its own sentence alone. Under the same
  `pg_advisory_xact_lock(1)` as the raise above (`INV-ADDPAY-060`), because close-or-create is a
  find-then-write rather than an atomic fenced update. On the PRIMARY path there is
  never an `OPEN` row to close — nothing raises one for a primary intent — so the
  create arm is the only one reachable there.
- **Legacy: settles tasks raised before #4317.** Since #4317 every booking edit
  is priced from stored data (`INV-MOD-028`) and nothing raises this kind; the
  tasks already OPEN are worked through this lifecycle until waves B and C of
  epic #4302 settle them and retire it. It was created by a **booking edit whose
  exact sold price could not be read from the booking's own stored history**
  (#3030, epic #2797; `kind` `EDIT_FINANCIAL_REVIEW`). Owner decision D1: the
  stay change is applied and
  only the MONEY is held, so the booking never disagrees with reality while an
  admin prices the adjustment. Raised by `raiseEditFinancialReviewTask`
  (`src/lib/edit-financial-review.ts`) INSIDE the caller's transaction, so the
  structural edit and the one task are atomic locally, and under
  `pg_advisory_xact_lock(1)` — the same cohort and the same reason as the two
  raisers above, because create-or-find is a find-then-write. Idempotent on the
  `occurrenceKey` rather than on any `reason` sentence: text is not an identity,
  and #3030 rejects it as one by name. This is the only creator that may leave
  `amountCents` and `paymentId` NULL (owner decision D2), and it carries the D3
  evidence in `reviewContext` — the cause, the guest strand, the nights given
  back, the stored guest total and whatever stored night prices existed, and the
  booking dates. The booking's payment and rate history is deliberately NOT
  copied there: the admin surface links to the live one. #3032 adds the
  `bookingModificationId` the completion settles against (owner decision
  D-3032-1) to that context - a pointer to a row, deliberately NOT part of the
  occurrence identity, so carrying it cannot re-identify a replay. #3030 shipped
  the state and #3032 the settlement and the fence; #3031, #3032 and #3166 added
  the raise callers, and #4317 removed every one of them.

**An OPEN review no longer refuses an edit** (#4344 wave C2). #3032's
pending-review fence refused a money-affecting edit while a review on the
booking was OPEN, with a `409` coded `EDIT_FINANCIAL_REVIEW_PENDING`; a
consent-authority removal (owner decision D-14) was exempt. Wave C2 removed the
fence and its pending-review banner, list label, pay-link note and email note.
That rests on no review being OPEN: #4343's clean-up settles them, and the
owner confirms its census reads zero before this release serves. A consent removal that came
off while a review was open already credited the guest, so
`bookings:edit-review-cleanup` dismisses the review that guest was on instead of
settling it, and its own completion is refused under the same lock if a removal
lands mid-run. An officer cannot close one by hand: the task route refuses an
edit review (wave C1).

The transition is a status-fenced conditional update, so a double click can
never double-apply the allocation, and the row is never processed by any cron —
it deliberately is not a `PaymentRecoveryOperation`. (That dispatcher's final
arm used to execute ANY unknown enum member as a superseded-payment Stripe
refund; since #2262 it rejects an unhandled type with an explicit throw, but a
task a cron must never execute still does not belong in a cron-executed table.)

To verify: whether Internet Banking uses the same `PaymentStatus` transitions
or Xero invoice state as the effective settlement state.

## Seasonal Membership Assignment Lifecycle

```text
seed/backfill creates current-season assignment
admin previews member seasonal type change
admin enters reason and saves with matching preview token
audited assignment create/update
season roll-forward dry-run -> reviewed exceptions -> idempotent copy
```

The preview reports future confirmed bookings, draft bookings, waitlist records,
current subscription state, recent subscription history, and resulting booking
and subscription behavior. The save does not reprice existing future bookings,
rewrite subscription/payment/Xero history, or call provider systems. The saved
assignment is enforced the next time a booking is quoted, created, confirmed
from draft, joined, or repriced by an allowed modification path.

## Fee Configuration Lifecycle

```text
migration -> public membership types hidden
legacy entrance amount -> authoritative row at migration-date boundary
membership editor -> public copy/listing review -> audited save -> cache invalidation
finance editor -> validate cents/dates -> lock schedule key -> reject overlap | audited save
family billing mode = via billing member -> family recipient removed -> billing member cleared -> visible billing exception
family billing mode = members individually -> family-billing card hidden, no billing-member exceptions, PER_FAMILY create/update rejected server-side
```

The `familyBillingMode` setting on `MembershipSubscriptionBillingSettings` (edited
from `/admin/subscriptions`) selects between the two branches above. It defaults
to `BILL_FAMILY_VIA_BILLING_MEMBER`, so existing clubs keep today's behaviour.

This lifecycle creates no invoice and calls no provider. During the one-release
bridge, a category with no current entrance schedule reads its deprecated
granular/flat mapping amount; a current schedule always wins.

## Membership Subscription Charge Lifecycle

A birthday adjustment starts `PENDING`. A top-up follows its linked invoice's
payment status, or becomes `VOIDED` if that invoice is voided or deleted. A
credit waits while its season has no invoice, or Xero holds that invoice
voided, deleted or not yet approved. It is only ever settled against the
season charge it was measured from: if that charge is voided and the season
billed on another, or the season ends without one, the operation fails for
Finance and the adjustment stays `PENDING`. It reserves its season invoice, and
the share of the credit that invoice still owes, before sending a note to Xero.
A retry uses that same invoice and share even if its balance has changed. It
becomes `CREDITED_ON_INVOICE` after allocation, in the transaction that posts a
member credit lot for any remainder, or `CREDITED_TO_ACCOUNT` (the invoice was
paid) in the transaction that posts its member credit lot and queues the note.
Neither outcome is eligible to grant another credit.

```text
annual preview (read-only) -> explicit unchanged-token confirmation -> QUEUED
new-member approval -> configured plan -> QUEUED
either of them, a member it billed paid or invoiced while it ran -> refused as a changed preview, nothing saved (#4519)
either of them while Xero is off -> QUEUED with appOnly set: billed in the app only, no outbox row, never invoiced
  (a covered row that read NOT_REQUIRED becomes NOT_INVOICED, so it can be marked paid or let off)
  then or later (INV-INT-040, #4519); shown as owed, part marked or paid from the members it covers, not from its status
appOnly charge of the current season -> the last member it covers is cancelled, with none of them marked paid -> VOIDED in the approval, its
  claims released and each voidGeneration bumped (INV-MONEY-061); with one marked paid it stays owed for an officer
new-member approval -> incomplete plan -> OPEN billing exception (approval stays APPROVED)
QUEUED -> outbox claim -> invoice create OR exact existing-invoice adoption
invoice identity persisted locally -> INVOICE_CREATED -> Xero email -> EMAILED
  a covered season row already on ANOTHER live invoice -> row moves to this one (a PAID row stays); the other is
  kept as an active OTHER_SUBSCRIPTION_INVOICE link on the row, and a REVIEW operation
  SECOND_LIVE_SUBSCRIPTION_INVOICE is written FAILED, replayable false, once ever for that row and pair
  (INV-MONEY-059, ALP-1343); the charge, its operation and its email go on unchanged
    -> officer settles it in Xero, then Resolve (fixed in Xero); terminal, never raised again
    -> own invoice voided -> active other link still stops a replacement bill for the member
       (before it releases a void, the check looks once for a live invoice raised by hand on the member's contact, then releases and puts the row on it in one transaction; a listing or a link that fails releases nothing)
    -> later checks: beside that void, while no live charge bills the row, a hand-made one credited in full (PAID in Xero) is not linked and the row
       reads NOT_INVOICED, unless another live one is found; even where the void is dated outside the season and Xero does not list it: the VOIDED charge and its released claim say so (ALP-1445).
       Beside the credited one, one known only by a fee code is that other live one only where the voided bill, as Xero lists it or else by the charge's saved lines, was known no better
    -> other invoice voided, deleted or excluded by Finance -> link inactive, no longer holds billing; a season row
       still naming that invoice -> NOT_INVOICED
    -> member linked to a different Xero contact, or merged -> no change; it holds until voided or excluded
    -> no live one counted -> the contact's others, less any plainly for something else, are kept on the season row
       (`uncountedXeroInvoices`, INV-MONEY-064, ALP-1462); the next preview that bills the member warns of them and confirming still bills
  a VOIDED charge, all claims released, no payment, not replaced -> every member it covered read in Xero as holding
  another live or paid season invoice -> its debt leaves the money journal; the charge stays VOIDED (INV-MONEY-062)
    -> one of them no longer covered (that invoice voided, credited in full or excluded), or marked paid by hand -> the
       debt returns, once; Xero unreadable -> no change
    -> only some of a family covered, and one still a member is not -> still owed; the season's daily look writes one REVIEW
       operation VOIDED_FAMILY_BILL_PART_COVERED per charge, ever
      -> debt cleared, or any of them billed again -> closed by the app; opened again if the debt returns part covered
      -> the one left out marked paid by hand or gone, or nobody covered any more -> closed by the season's look; opened again the same way
      -> officer resolves it -> terminal, never opened or closed by the app
    -> billed again -> replaced (INV-MONEY-060); never cleared or returned after that
  a webhook before the worker saves the invoice id -> the active charge's reference identifies it for the same check
  an invoice recorded for another purpose, such as a joining fee -> no other link or task
  a membership check that began before that save and links the other invoice after it -> the next check follows the
  charge's invoice, and records the same link and task
INVOICE_CREATED -> email fails -> EMAIL_FAILED -> retry -> same invoice -> EMAILED
outbox claim -> charge already invoiced AND emailed -> operation SUCCEEDED (skipped ALREADY_EMAILED; no provider call) (#3971)
FAILED operation -> Xero Operations Retry -> same row PENDING, same correlation key (charge from localId, INV-INT-026)
  refused (409, no write) when the charge already has a Xero invoice, needs none (VOIDED/NOT_REQUIRED/NO_INVOICE),
  another attempt for it is live, or a sibling was resolved in Xero after the row was queued
provider reference exists but snapshot differs -> CONFLICT (no provider rewrite)
outbox claim -> a covered subscription already PAID, no invoice yet -> CONFLICT (SUBSCRIPTION_ALREADY_PAID; no provider call)
CONFLICT (SUBSCRIPTION_ALREADY_PAID) -> officer "Close: already paid" (finance edit, required reason) -> NOT_REQUIRED (#4098)
  only while EVERY covered subscription is still settled — PAID, or NOT_REQUIRED for an exempt member
  (re-checked in the guarded write); releases the
  charge's ACTIVE coverage claims and bumps each voidGeneration; audited; a repeat is a no-op success;
  refused (409, no write) while an invoice operation for the charge is queued or running, or while
  any covered subscription is unsettled (advice: pay the rest then close, or unpay every one then Retry);
  Close is offered only where every active covered subscription is settled
NOT_REQUIRED (closed) family charge -> still counts as billing its family (a new joiner -> FAMILY_ALREADY_BILLED)
  until a covered member's PAYMENT is reversed (PAID at the close, recorded on the released claim, and no longer
  settled) -> the next preview re-bills the family on a NEW charge beside the retained row; only SOME payments
  reversed -> CLOSED_FAMILY_PARTLY_REVERSED warning, and an officer's confirm still invoices the full family fee
  (#4110; the unique index covers live charges only); a member NOT_REQUIRED at the close later moved to
  NOT_INVOICED (assignment save, membership sync) is no reversal -> the family stays billed; only members still
  BILLED through the family count (their billing family when they are in several), so a covered member who moved
  to another family and was then reversed does not re-bill the old one
two closed charges for one family/type/season, no live one -> the NEWEST closed charge decides alone WHETHER the
  family is re-billed (owner, 16 Oct 2026: "newest charge wins"; rows are grouped and sorted, never read in arrival
  order): while it is settled the family stays billed even if a payment only an older closed charge covered was
  reversed; when it re-bills, the CLOSED_FAMILY_PARTLY_REVERSED warning still counts a payment standing under ANY
  closed charge for the family (decision 1)
member a closed charge for the family covered who is no longer settled — exempt at that close and now owing, or
  paid there and since reversed — while the newest still bills the family ->
  CLOSED_FAMILY_MEMBER_NEEDS_DECISION (withheld, counted under "Needs your decision"; the family is never re-billed;
  Finance marks the member Paid if the family fee covers everyone, otherwise invoices the difference in Xero by
  hand) -> regenerated by every preview, so it stays OPEN across runs and refreshes -> member settled or holding
  a Xero invoice -> no longer regenerated -> the next confirm or refresh RESOLVES it (#4110 decisions 4 and 5);
  a covered member still settled (a tier-exempt child still NOT_REQUIRED) gets no exception at all
bare live Xero invoice held by a member a closed charge for that family AND type covered without a standing payment
  (exempt at a close, or reversed under an older charge and not paid at the newest close: Finance's difference
  invoice) -> does not suppress the family, so a later reversal still re-bills it; any other bare invoice, including
  a parent's own family invoice when they were paid at the newest close, suppresses as #2161 requires
family with a reversal under the newest closed charge, held back (#2161 bare invoice, active family claim or
  operator marker) -> every member a closed charge covered who is no longer settled (reversed under the newest or
  an older charge, or exempt at a close) gets CLOSED_FAMILY_MEMBER_NEEDS_DECISION naming what holds the family
  (an invoice, a family charge or an operator's marker); a new joiner gets none; never a re-bill, and an approval
  bills nothing
re-bill of a closed family while a member's difference invoice passed the hold (same type, basis not per-member) ->
  CLOSED_FAMILY_REBILL_BESIDE_INVOICE warning naming the member and invoice (an officer confirms through it; an
  approval withholds the family for Finance)
stated limit: a member PAID through a Xero invoice at the close, moved to an exempt type (the sync's NOT_REQUIRED
  write clears the link) and back (NOT_INVOICED), reads as reversed until the next paid-status refresh relinks
  the still-paid invoice; a preview in that window offers the family for re-billing
membership approval (NEW_MEMBER_APPROVAL) preview with a CLOSED_FAMILY_PARTLY_REVERSED warning -> that family is
  withheld (no charge), the warning persisted OPEN for Finance and counted -> Finance's confirm invoices it and
  RESOLVES the warning (resolvedVia CONFIRM)
VOIDED family charge -> never counts as billing its family -> re-billed by the next preview (#2147, #4110)
invoice attempt in Xero when the close lands -> guarded INVOICE_CREATED write matches nothing -> no link,
  no downgrade, no email; the closed charge carries STRAY_INVOICE_AFTER_CLOSE naming the invoice to void
provider reference exists but is not AUTHORISED -> CONFLICT (never emailed)
late member joins already-billed family -> FAMILY_ALREADY_BILLED exception (old coverage unchanged; no second invoice)
stale per-family schedule under individual billing -> PER_FAMILY_FEE_IN_INDIVIDUAL_MODE exception (no invoice; basis must change)
NO_INVOICE -> NOT_REQUIRED (zero-cent durable snapshot; no provider work)
age-tier not subscription-liable, no PER_MEMBER fee due -> Exempt (no charge, no MISSING_FEE_SCHEDULE; confirm writes NOT_REQUIRED; PER_FAMILY child stays family-covered)
OPEN exception -> superseding confirm run -> RESOLVED (resolvedVia CONFIRM)
OPEN exception -> edit-gated preview refresh no longer regenerates it -> RESOLVED (resolvedVia PREVIEW_RECONCILE; whole-club refresh resolves every superseded OPEN row, member-specific and club-level null-member alike; read-only GET never resolves)
```

To verify: preview digest changes with fee/recipient/due-day inputs; only finance
edit can confirm/retry/configure; explicit account/item mapping is frozen;
concurrent/replayed confirmation creates one
coverage row; fee/family changes do not mutate history; invoice identity commits
before email; email retry never calls create for a persisted invoice; exact
existing invoices are adopted; amount/contact/account mismatch becomes visible
`CONFLICT`; automatic post-approval failures never roll back approval.

`NOT_REQUIRED` and `VOIDED` are the no-invoice statuses
(`MEMBERSHIP_CHARGE_NO_INVOICE_STATUSES`): the enqueue (and so Retry), the
outbox worker, its failure handler and Xero Operations Retry never invoice or
reopen a charge in either, and the worker skips an operation queued for one in
a race. A `NOT_REQUIRED` charge on any basis but
`NO_INVOICE` is one an officer closed as already paid, because confirmation
writes `NOT_REQUIRED` only for `NO_INVOICE`. The close releases the claims
(rather than keeping them, as a `NO_INVOICE` charge does) so the subscription is
left exactly as a member marked paid before billing: skipped while PAID, and
re-billable with a fresh idempotency key if the manual payment is later
reversed — on a per-family charge too. A closed family charge keeps counting
as its family's charge while every subscription it covered is settled, so a new
joiner still meets `FAMILY_ALREADY_BILLED`; a reversal stops it counting, and
the family/type/season partial unique index (live charges only, #4110) lets the
re-bill's new family charge sit beside the retained row. A VOIDED family charge
never counts. It takes `lock(1)` first (#4519), then the charge claim and
the PAID check are each a guarded write, so two closes close once and a
reversal that commits first rolls the close back. Every charge-status write the
invoice pipeline makes is guarded to live charges, so none can reopen a closed
charge; an attempt already in Xero when the close lands leaves its invoice as a
stray the officer voids, named on the closed charge.

## Member Subscription Status Transitions

`MemberSubscription.status` is one of `NOT_INVOICED`, `NOT_REQUIRED`, `UNPAID`,
`PAID`, `OVERDUE`.

```text
(no row) -> NOT_REQUIRED            membership type never owes (ensureDefaultSeasonSubscriptionForNewMember, billing NO_INVOICE)
(no row) -> NOT_INVOICED            billing sweep creates a billable-but-uninvoiced row
NOT_REQUIRED -> NOT_INVOICED        REQUIRED-type season assignment supersedes a stale creation-seeded NOT_REQUIRED row (reconcileSeasonSubscriptionForAssignment, #2149)
NOT_INVOICED -> UNPAID              Xero subscription invoice created (xero-subscription-invoices)
UNPAID/OVERDUE <-> PAID             Xero discovery/webhook reflects the invoice's real payment state
UNPAID/OVERDUE/PAID -> NOT_INVOICED Xero invoice observed VOIDED/DELETED (#2147): invoice link nulled, member re-billable — deliberately reads NOT locked out (was UNPAID/locked out pre-#2147)
NOT_INVOICED -> PAID (manual)       manual mark-paid (finance:edit) — sets manuallyMarkedPaidAt/By/Note, never calls Xero
PAID (manual) -> NOT_INVOICED      manual reversal when no Xero invoice link exists (clears provenance)
PAID (manual) -> UNPAID            manual reversal on a legacy row that somehow carries an invoice link (clears provenance)
PAID (manual) -> Xero-derived       a real Xero invoice links: Xero is authoritative again and the write clears the manual provenance columns
```

`uncountedXeroInvoices` is a note beside the status, never a status (`INV-MONEY-064`):
each check that leaves a row `NOT_INVOICED` replaces it, one that links an invoice or
reads `NOT_REQUIRED` empties it, and a manual mark or its reversal leaves it alone.
Releasing a void writes it only on a row that exists, and never adds one.

Guards: manual mark-paid exists for cash payments where NO Xero invoice exists,
so it is rejected (409) when the row carries a Xero invoice link ("record the
payment against the invoice in Xero instead"), when the row is already `PAID`,
and on `NOT_REQUIRED` rows (nothing to pay); manual reversal is allowed only on
a row with `manuallyMarkedPaidAt` set. Both manual writes are status-fenced
conditional updates (409 when the row changed concurrently). The annual-invoice
sweep never invoices a row already `PAID` (manual or Xero), and
`createXeroMembershipSubscriptionInvoice` conflicts
(`SUBSCRIPTION_ALREADY_PAID`) instead of minting an invoice for a charge whose
covered subscription became `PAID` while it was queued. `checkMembershipStatus`
never downgrades a manually marked-paid row that carries no Xero invoice link
(enforced by a write-time fence, not just an up-front read), and
`flushMemberSubscriptionHistory` never deletes a manual-PAID row on contact
link/push/unlink. The assignment reconcile
(`reconcileSeasonSubscriptionForAssignment`, #2149) only ever flips a row that is
still the untouched creation-seeded `NOT_REQUIRED` default (null Xero invoice, no
ACTIVE charge-coverage claim — `releasedAt IS NULL`, the #2147 "already billed"
rule, so a released claim from a voided invoice does not block the re-billable
member — and no manual mark-paid) and only when the newly-effective
type is `REQUIRED`; it is a status-guarded, idempotent `updateMany` (no advisory
lock, no provider call) that runs inside the assignment transaction, so it can
never downgrade a paid/invoiced/covered/manual row and never fires for a
`BASED_ON_AGE_TIER` type (whose `NOT_REQUIRED` row is the authoritative #2041
season-start exemption). When it flips a row, a family payment that stood only
because this member owed nothing is reversed in the same transaction
(`INV-MONEY-061`). So it is when the club's choice of liability rule flips the
row (`clearStaleNotRequiredRows`, #5190). Every manual transition is audited with the acting admin.

The annual sweep (#2147) skips a member who is already `PAID` **OR** holds a LIVE
Xero invoice link (any of UNPAID/OVERDUE/PAID) — an additive dedup guard so an
invoiced-but-unpaid member is never double-billed, while a manually marked-paid
member (PAID, null invoice link) is still skipped. On a void/delete the sync
marks the covering `MembershipSubscriptionCharge` `VOIDED` (kept for audit, never
re-enqueued), releases its coverage claim (`releasedAt` set — row kept), and
bumps `MemberSubscription.voidGeneration` so a re-bill mints a NEW charge with a
fresh idempotency key. Closing a charge as already paid (#4098) releases its
claims and bumps the generation the same way, leaving the row `PAID`. A voided
per-family charge never counts as the family's charge in the preview; a closed
one does until a covered member's payment is reversed — `PAID` at the close
(the close records each claim's status in `subscriptionStatusAtClose`) and no
longer settled — so a new joiner is still refused but a reversed member is
billed again on a new family charge, with a warning when only some payments
were reversed (owner decisions, 15 Oct 2026; #4110). An exempt member,
`NOT_REQUIRED` at the close, had no payment to reverse: an assignment save or
membership sync that later moves them to `NOT_INVOICED` leaves the family
billed, and Finance is asked to decide how to bill them
(`CLOSED_FAMILY_MEMBER_NEEDS_DECISION`, owner decision 4, 16 Oct 2026). With
two closed charges for one family the newest decides (owner decision 5).

To verify: manual mark-paid sets PAID + provenance and never calls Xero; the
sweep skips a manual-PAID member and an invoiced-but-unpaid member; a Xero
force-sync leaves a manual-PAID row untouched; a contact link/unlink resync
leaves a manual-PAID row in place; reversal restores UNPAID vs NOT_INVOICED by
invoice-link presence; a voided invoice makes the member NOT_INVOICED and
re-billable with a new charge.

## Committee Assignment Lifecycle

```text
seed/migration creates committee master roles with role email aliases
admin creates or archives master role
admin links member to role from member detail
new assignment starts hidden/unpublished
admin edits blurb/sort/published/show-phone/contactable flags
audited assignment update or deactivate
published assignment appears on public committee surfaces
contactable published assignment can receive server-routed contact form mail through the role email alias, or the linked member email when the role email is blank
```

## Food Order Lifecycle

Fork triyder/AlpineClubBookingsNZ#121 (`src/lib/food-orders.ts`, guide [Food Orders](guides/food-orders.md)).

```text
member places an order -> OPEN, every item unreceived (order, items and audit
  row in one transaction; the food officer email is queued only after it commits)
items received (one or more, OPEN only), in ONE transaction:
  1. take the order row: updateMany WHERE id AND status = 'OPEN' (touch
     updatedAt); count 0 -> 409 "already received", nothing written. This row
     lock serialises concurrent receipts on one order.
  2. mark the chosen items still unreceived (receivedAt, receivedById); none
     left to mark -> 409, rolled back
  3. audit food_order.items_received (items marked, count remaining)
  4. if no item remains unreceived: OPEN -> RECEIVED by updateMany WHERE
     status = 'OPEN', receivedAt/receivedById = this moment and person, audit
     food_order.received
  partly received stays OPEN ("2 of 5 items received")
item received and order RECEIVED are terminal: no unticking, no reopening
price (either status): updateMany WHERE priceCents = the amount the caller's
  screen showed; a mismatch answers 409 and writes nothing; each change audits
  the old and new cents; the price moves no money
```

Who may make either transition is `canManageFoodOrder`: a hut leader whose
access window covers today at that order's lodge, or Lodge Operations edit (a
committee role alone does not; owner decision on PR #5143, 15 Nov 2026). No
advisory lock is taken: the order shares no row or key with any booking,
capacity or settlement writer. The receipt and price races are checked against
real PostgreSQL by `food-order-races.realdb.test.ts`: two concurrent final
ticks close the order once, and two price saves from one screen leave one
winner and one conflict.

## Refund And Credit Lifecycle

Known credit types: `CANCELLATION_REFUND`,
`BOOKING_MODIFICATION_REFUND`, `ADMIN_ADJUSTMENT`, `BOOKING_APPLIED`.
Known admin credit adjustment statuses: `PENDING`, `APPROVED`, `REJECTED`.
Known refund request statuses: `PENDING`, `APPROVED`, `REJECTED`.

```text
refund requested -> approved/rejected -> Stripe refund or Xero credit/member credit
approved, not by card -> OPEN officer refund task -> COMPLETED records the refund (#3827, D-3813-7)
bank transfer refund a credit note may repeat -> held as one PENDING request the app files (ALP-1230, INV-PAY-196); a later cancel or edit adds to it
held request approved (the same refund; the held amount only) -> OPEN officer refund task, as above
held request declined (a second refund) -> the note's cents counted on the payment, in the same transaction
officer refund task that carries the check: COMPLETED (the same refund); DISMISSED as raised in error (a second refund) -> the note's cents counted, any rest a new OPEN task; DISMISSED otherwise -> the note stays unanswered
admin credit requested -> approved/rejected -> MemberCredit created/applied
admin deduction of noted credit approved -> reserved -> Xero correction COMPLETED (or CANCELLED and restored, or ended in part: COMPLETED with the uncorrected notes' cents restored, #5551)
Xero overpayment conversion requested -> approved (Xero balance re-read, capped, earlier own-money grants held back net of deductions of their own credit; backed lot, no note) / rejected (#5204)
mark that a grant's overlap with a Xero overpayment was sorted in Xero requested -> approved (Xero balance re-read; no credit written; the advice to deduct ends) / rejected; approved -> withdrawn by one officer with a reason, status stays APPROVED (#5682, INV-PAY-187)
admin deduction naming a grant and a Xero document requested -> approved (Xero balance re-read; only that document's converted credit; applied at once, nothing sent to Xero, the advice to deduct ends) / rejected; never withdrawn (#5682, INV-PAY-187)
"Member's own money" credit requested (receipt account chosen) -> approved: usable credit + one OWN_MONEY_OVERPAYMENT queued / rejected (#5527)
"Member's own money" request made before #5527 (no receipt account) -> approval refused; rejected only (#5527)
admin deduction of overpayment-backed credit approved -> applied at once, nothing sent to Xero, queue flags the overpayment (#5204)
MemberCredit available -> applied to booking -> ledger remains linked
```

To verify: all paths that update refunded totals and whether completed refund
requests are represented by status, payment/refund rows, or both.

### Credit deduction Xero correction (#5241)

Known `AdminCreditDeductionCorrection` statuses: `RESERVED`, `COMPLETED`,
`CANCELLED` (`INV-INT-045`). One row per approved deduction that takes credit
with a Xero credit note; deductions of noteless credit alone have none.

```text
deduction approved -> RESERVED (write-down rows hold the cents; one ADMIN_CREDIT_DEDUCTION_CORRECTION queued)
RESERVED -> COMPLETED   every line voided or billed back in Xero; member-facing notice written
RESERVED -> RESERVED    a Xero failure; the operation is FAILED and only Retry or Cancel moves it
RESERVED -> CANCELLED   officer cancel with no line completed, only while Xero holds nothing of the correction; restore rows give the cents back
RESERVED -> COMPLETED (part)   officer cancel with a line completed; restore rows give back only the other lines' cents (#5551)
```

Every transition is a status-guarded `updateMany` under the credit-ledger lock
of the member who holds the correction when the lock is taken: after a member
merge the worker moves to the surviving member's lock, and a cancel under way
is refused (ALP-1206). `providerMutationStartedAt` records that a Xero write may
have landed; while set, cancel is refused. A failed run clears it only when
the run ended on a definite answer: Xero refused a
request outright, a call was refused before anything was sent, or Xero's own
state refused the correction before that run wrote. Cancel claims the
operation's row exactly as it read it before asking Xero (status, `startedAt`
and `updatedAt`), so a run in between refuses the cancel. The operation can be
retried or cancelled, never marked resolved.

"Partially completed" is derived, not a status: `COMPLETED` with `cancelledAt`
and `cancelledById` set. Each of its lines with no `completedAt` had its cents
restored; completed lines and noteless cents stay deducted. Cancel asks Xero
only about the unfinished lines, and under the lock refuses if the completed
set changed since it first read them. Member notice and invoice links are
written as for a full completion, for the cents that stay deducted. A reader that
sums ledger rows needs nothing more: each restored line's write-down row nets
against its restore row. One that sums requests takes the restored lines off
(`GIVEN_BACK_LINE_WHERE`), and one that asks what a line did in Xero requires
its `completedAt`.

A whole or part cancel keeps what it read of each note it gives credit back to.
If that note was voided, or is for less than the app's credit from it, the
message and the cancel's audit entry (`unbackedCents`) name the spendable cents
with nothing behind them in Xero (`admin-credit-deduction-unbacked.ts`). A note
merely used in Xero is not named: the outside-spend mirror takes that credit
back. The warning never stops the cancel.

### A member's own money receipt (#5527)

The lot has no status column: it is waiting while its approval request named a
receipt account and it has no `xeroCashCreditId` (`PENDING_RECEIPT_LOT_WHERE`,
`INV-PAY-174`). The `OWN_MONEY_OVERPAYMENT` operation moves through the
outbox's statuses:

```text
approved -> PENDING (member can spend; Xero allocation waits, no note minted)
PENDING -> RUNNING -> SUCCEEDED   receipt created or adopted (one exact match by reference), lot stamped, in one transaction
RUNNING -> FAILED                 Xero refused or could not be reached; the lot keeps waiting; Retry searches before it writes
RUNNING -> PARTIAL                several live receipts with the reference, only removed ones, or one that differs (a posted one on another contact than the lot's holder included): nothing linked or created; finance fixes it in Xero and retries
FAILED/PARTIAL -> PENDING         officer's Retry, the same key and request
FAILED/PARTIAL -> RUNNING         Record the receipt again: check all previous references and known bank transactions in Xero. No live receipt: advance the reference and key together, then record it
FAILED/PARTIAL -> RUNNING -> CANCELLED   Withdraw this credit: no live receipt, lot unstamped and wholly unspent. Record the deduction and officer's reason in the same transaction
SUCCEEDED (replayed)              the stamped lot is found; nothing sent
```

It cannot be marked resolved or non-replayable. If a merge moves the lot
between read and lock, the operation fails without stamping. An officer must
press Retry; that attempt reads the new owner. Until finance records a stuck
receipt, a booking that used the credit remains short by that amount in Xero.

## Waitlist Lifecycle

```text
capacity unavailable -> WAITLISTED
capacity opens/admin offers -> WAITLIST_OFFERED
offer accepted -> confirmed or paid booking
offer accepted with a price to pay, or force-confirmed, for a party with a child's night no adult covers and no approval for it, or at its own lodge with its review still open -> AWAITING_REVIEW
offer accepted at another lodge for a party with a child's night no agreed adult covers there (an invited member is asked again), approved before or not -> AWAITING_REVIEW
offer expires/declined -> WAITLISTED or CANCELLED
stranded free confirm, admin repair -> WAITLISTED
```

A lodge's minimum stay and paid-up-adult rules decide before and after an offer
(`INV-CAP-046`):

```text
WAITLISTED, a rule refuses the stay, beds free or not -> unchanged, next candidate tried
WAITLIST_OFFERED, rule changed since the offer, accept -> WAITLISTED, place kept, no new pass
either, first time for this lodge and rule -> one email to the member owed (`INV-CAP-047`)
```

An entry may legitimately sit over nights a whole-lodge hold covers (#2930).
That became reachable when the member calendar started letting a full future
night be selected — which is how the waitlist is reached at all — so
`capacity unavailable -> WAITLISTED` now includes "unavailable because the lodge
is held". It changes no transition. Promotion is gated on
`checkCapacityForGuestRanges(...).available`, and a hold forces that false
whatever the bed arithmetic says (`INV-CAP-021`), so the entry keeps its queue
position until the hold is released rather than being offered or cancelled. The
member is never told which of the two kept them waiting (ADR-001 decision 6).

Cross-lodge offers (ADR-004, `waitlistOfferedLodgeId` set) accept
differently: the entry never changes lodge. Confirming re-checks the
quoted price, creates a fresh booking at the offered lodge through the
standard creation path, and cancels the waitlist entry with audit links
between the two (`WAITLIST_OFFERED -> CANCELLED` + new booking). Price
drift at confirm refreshes the stored quote and asks the member to
confirm the updated figure; every revert to `WAITLISTED` clears the
offered-lodge fields. When an offer lapses, or `cancelBooking` cancels the
offered booking, the offer pass runs for the lodge that made the offer
(`waitlistOfferLodgeId`), not the entry's own (ALP-1261). An accepted offer's
entry and the past-date cancel start no pass. Once per lodge per club day, the
waitlist job also runs one for entries with a passed night and a night left.

A night that has passed changes the stay, never the status (`INV-CAP-044`):

```text
WAITLISTED, first night passed -> WAITLIST_OFFERED for the nights left, repriced, check-in asked for kept
WAITLISTED, a night passed, a night left -> considered once a day at each lodge by the waitlist job, even when no bed came free (INV-CAP-045)
WAITLISTED, nights left cannot be priced or are too few for the lodge's setting -> unchanged, next candidate tried
WAITLIST_OFFERED, a night passed since the offer, accept -> WAITLIST_OFFERED, shorter stay and price commit, same deadline (OFFER_NIGHTS_CHANGED)
WAITLIST_OFFERED, accept after an officer rejected its review -> unchanged (refused; the rejection cancels it)
WAITLIST_OFFERED, accept naming another check-in, or none for a shortened stay -> unchanged (OFFER_NIGHTS_CHANGED)
WAITLIST_OFFERED stamped "nights left", nights now too few, accept -> WAITLISTED, place kept
WAITLIST_OFFERED, every night passed, accept -> unchanged, refused
WAITLISTED or WAITLIST_OFFERED, force-confirm -> the nights left only; whole once every night has passed
AWAITING_REVIEW from a live waitlist stay, approve -> PAYMENT_PENDING for the nights left, at the price accepted for them
AWAITING_REVIEW from a live waitlist stay, approve, nothing left to pay -> PAID, or unchanged and refused (409) when there is no bed
AWAITING_REVIEW from a live waitlist stay, finished, or already invoiced or paid when its price would fall -> unchanged, approval refused (409)
PENDING or PAYMENT_PENDING from a live waitlist stay, its review opened without parking it, approve -> the same three answers, but it keeps its status while something is left to pay or its non-member hold is still running
AWAITING_REVIEW already finished at hand confirmation -> approve whole: PAID when it owes nothing, otherwise PAYMENT_PENDING
```

Every exit from an offer spreads `CLEARED_WAITLIST_OFFER`
(`waitlist-offer-fields.ts`), so the setting stamped on it goes too.

The admin waitlist view decorates active `WAITLIST_OFFERED` rows with the latest
`waitlist-offer` EmailLog status, read by the same rule the owed notices use
(`offerEmailRowState`, #5433), except that the notices and the lapse do not count
a row never handed to the mail server as told (ALP-1141). Failed, exhausted, bounced, or missing delivery
records are surfaced beside the offer with a link to email-deliverability
recovery, so state changes are not hidden behind best-effort email delivery; a
`QUEUED` row past its first attempt shows as retrying, a `FAILED` row with no
body to replay as exhausted, and a non-production copy's withheld email as held
back, needing nothing. An email that may already have arrived (`UNCONFIRMED`,
`INV-INT-043`) shows as `unconfirmed`: told, but with
`needsOperatorAction: true`, because an officer must check with the member
before pressing Try again (ALP-1124). It stays so when "No emails" withholds the
second copy an officer asked for, or a blocked address stops it: the page says
the second copy was not sent, never that the member was not told (ALP-1141). One
an officer's Try again has handed back, still waiting for the retry job, shows as
retrying.
A booking carrying the per-booking "No emails" switch (#2258) is excluded from
waitlist candidacy, so no NEW offer is made to a member who would not be told.
The exclusion is not retroactive: a switch turned on while an offer is already
live does not retract it, and the offer commits before its email is sent, so a
flip in between leaves a live offer with a withheld send. An entry in
`WAITLIST_OFFERED` whose offer is still unexpired therefore reports
`suppressed_live_offer` with `needsOperatorAction: true` (a live offer the member
was never told about; an offer holds no capacity, `INV-CAP-011`, though it can
hold a bed allocation, `INV-CAP-006`); one whose offer has
already lapsed reports the benign
`suppressed`. A silenced entry still in `WAITLISTED` has no EmailLog row at all
and is marked on the board from the flag. It shows no position and is not
counted in anyone else's while silenced; it keeps its `createdAt`, so clearing
the switch puts it back in its original place (`INV-LOCKOUT-060`).

Deactivation stops new offers at that lodge, including as an alternate
(ALP-1211, `INV-CAP-041`). Its entries keep their join time without a number.
Unless silenced, they may still receive and can accept offers at open lodges
they named. With none open, or with a promo code (never offered at another
lodge, `canOfferAtAnotherLodge`), offers pause. Deactivation does not withdraw
a live offer whose email went. One whose email was never started is put back by
the owed-notice sweep (ALP-1221, limits below). A same-lodge confirm does not
read `Lodge.active`, so an offer left in place can still be accepted until it
expires. A cross-lodge confirm refuses a deactivated offered lodge and reverts
the entry to `WAITLISTED`.

A waitlist position is never stored on a transition (#5402, `INV-CAP-041`). It
is read from the live queue whenever it is shown, so every transition out of
`WAITLISTED` (cancel, offer, force-confirm, the past-date cron) moves the entries
behind it up without writing anything to them. An offered entry is already out
of the count, so its accept (same-lodge, or the cross-lodge
`WAITLIST_OFFERED -> CANCELLED` replacement) changes no one's number, and a
revert to `WAITLISTED` (an expired offer, a capacity-lost or failed confirm,
return-to-waitlist, an unsent offer at a switched-off lodge) puts the entry back
at its original join time. Exits still write `waitlistPosition: null` until that
column is dropped.

**An expired offer's place goes on down the queue (#5410, `INV-CAP-042`).**
`expireStaleOffers` reverts each stale `WAITLIST_OFFERED` entry to `WAITLISTED`,
then makes one offer pass per lapsed offer, in join order. That pass starts just
after the lapsed entry's join place, even when the entry itself is now silenced
or its home lodge deactivated (ALP-1211), wraps to the front, and reaches the lapsed entry
last, with any opportunity of another booking whose offer lapsed in the same
run, at any lodge, just before it. Under
`OWN_LODGE_FIRST` the lapses go after the cross-lodge opt-ins as well (owner
decision, 23 Nov 2026), the one exception to own lodge first. So the
same run offers the place to the next party that fits, the lapsed entry keeps its
original place and number, and a queue of one is offered again. Offers that
lapse in turn walk the place down the queue and wrap to the front only after
everyone has had a turn. Nothing is stored: every other offer pass (a
cancellation, a date change, a payment-pending expiry, a group settlement, a
return to the waitlist) walks the plain order, so it can offer a still-free place
to a member who let it lapse earlier. In that one re-offer, a member ahead of
the lapsed one who has not yet had the offer is considered after those behind
it; they keep their place.

**An offer's window runs from the email that tells the member (#5433,
`INV-CAP-043`, owner decision D2).** The offer pass records the member's offer
email and the officers' alert as owed notices in the offer's own transaction,
and sends them after the commit; the lapse records its "offer expired" email
the same way (Email Retry Lifecycle, below). Whether the member was told is
read from the offer email's own row, one definition everywhere
(`OfferEmailState`): `SENT`, `QUEUED` on its first attempt (`unconfirmed`: it may
have arrived) and a withhold by
design ("No emails", a non-production copy) are told; a `FAILED` row the retry
cron can still replay (`isReplayableFailedEmail`, the cron's own rule, which
includes a fail-closed "No emails" read: it keeps its body) or a `QUEUED` row
past its first attempt claimed within `replayInFlightWindowMs()` is the cron's
(the longest a replay can still be sending: the transport's setup timeout plus
ten inactivity timeouts, one per server reply after setup, never under
`EMAIL_RETRY_BACKOFF_MS`; 20.5 minutes with the default timeouts, at most 110);
an older such `QUEUED` row (a replay whose `SENT` write failed after the
provider accepted it, or that died mid-send) counts as told, the same limit as
a first attempt, and so does such a row once the stranded-email sweep has
flagged it `UNCONFIRMED` at the retry ceiling (#5298, `INV-INT-043`). That mark is
about the first copy, so it outlives a second one an officer's Try again asks for:
the row is the cron's while the cron can still replay it, and reads as
`unconfirmed` again if that try fails (ALP-1121), is withheld by "No emails" or is
stopped by a blocked address (ALP-1141). Any other `FAILED` row or a `BOUNCED`
one is undeliverable; no row is never sent. The officers' routine offer alert
says an `unconfirmed` email may or may not have been delivered, never that the
offer was sent (`waitlist-offer-alert-note.ts`). **One exception to the first
attempt's `QUEUED`:** a row recorded but not yet handed to the mail server
(`isNeverHandedOver`) is not told, since nothing of it has gone. Both the
officers' alert and the member's own notice wait while the row is so: after the
first attempt, in the sweep and past the cut-off, with no restart and no second
send, because the retry job, which runs that sweep first, has yet to send the
email or give up on it (ALP-1141). Both the first attempt
and the sweep read the row again after their send, because a send can return
without reaching the member: a suppressed address is recorded `BOUNCED`, and
an empty or placeholder address is recorded nowhere. Told, the notice clears;
the cron's, it waits; otherwise the officers are alerted once. **Stated limit:** an
email withheld by "No emails" counts as told, and turning emails back on
sends nothing (`booking-no-emails-service.ts`), so a member whose emails are
turned back on during a live offer is not told of it, though they are told if
it expires; the officers' alert says so and asks them to contact the member
or retract the offer. When the email retry job's sweep, not
that first attempt, sends the offer email (only when it was never sent), it
restarts the window first: a full window from the sweep's own clock, capped
at the start of the check-in date in the club's time zone (owner decision D6)
and never earlier than the deadline in force, in its own lock(1) and
lodge-keys transaction whose claim is guarded on the status, the offer's
`waitlistOfferedAt` and its original deadline. So each offer is restarted at
most once; a later sweep sends with the deadline then in force. Then it sends,
stating that deadline. An offer whose deadline passed unread but which the
expiry has not yet reverted is revived this way. The restart moves only
`waitlistOfferExpiresAt`, so the offer keeps its identity and its one email,
and the cross-lodge confirm's later phases treat it as the same offer. When
less than the waitlist wait (`WAITLIST_NOTICE_SWEEP_AFTER_MS`) would remain,
or no email can go, nothing is restarted. With too little left, or an owner
address that is missing, a placeholder or on the email block list (read
before the restart, outside its transaction), no offer email goes and the
officers are alerted instead; with the booking's "No emails", the email is
recorded as withheld, which counts as told.

An offer never sent whose offered lodge has since been switched off is not
sent either (ALP-1221). The offered lodge is the booking's own when the offer
names no other; a closed own lodge does not stop an offer at an open one. The
same transaction, which also holds the offered lodge's key, puts the entry back
to `WAITLISTED` with the cross-lodge confirm's own revert
(`revertOfferToWaitlisted`). It keeps `createdAt`, so its original place
(`INV-CAP-041`), and leaves one audit row (`waitlist.offer_put_back`). It is
not a lapse: no "offer expired" email, officers' alert
or re-offer pass, and `INV-CAP-042` does not apply. Both owed notices clear, the
officers' because the offer has moved on. If the row changed under the revert,
it throws and the notice stays owed for the next sweep. **Stated limits:** the
first attempt, right after the offer commits, does not read `Lodge.active`; nor
does the retry job's replay of an offer email that was started and never went,
whether the send failed or the app stopped before handing it to the mail server
(ALP-1285); and an address that cannot be emailed is found before this check, so
that offer stays as it is and the officers are alerted.

```text
WAITLIST_OFFERED, offer email owed -> first attempt sends -> window unchanged
WAITLIST_OFFERED, offer email owed -> sweep: email told -> cleared, window unchanged
WAITLIST_OFFERED, offer email owed -> sweep: email the retry cron's -> kept, window unchanged
WAITLIST_OFFERED, offer email owed -> any reading, past the cut-off too: email never handed over -> kept, window unchanged
WAITLIST_OFFERED, offer email owed -> sweep: email undeliverable, or the address cannot be emailed -> officers alerted once, window unchanged
WAITLIST_OFFERED, offer email owed -> any send returns, row not told -> officers alerted once (or kept while the retry cron has it)
WAITLIST_OFFERED, offer email owed -> sweep: never sent -> restart once (lock(1) + own and offered lodges, guarded) -> send with the deadline in force
WAITLIST_OFFERED, offer email owed -> sweep: never sent, offered lodge switched off -> WAITLISTED in its original place, nothing sent, both notices cleared
WAITLIST_OFFERED, offer email owed -> sweep: under the waitlist wait left -> officers alerted once, nothing sent
WAITLIST_OFFERED, offer email owed -> sweep: restart claim lost (confirmed, expired, re-offered) -> nothing sent
WAITLIST_OFFERED, offer email never told -> expires -> WAITLISTED, no "offer expired" email, one officers' alert
```

A stop between the restart and its send, or a send that fails before its
row, leaves the window restarted and the marker claimed; the next sweep, at
least the waitlist wait on, finds the restarted deadline and sends with it.
**Stated limit:** a member told on such a later attempt has the remainder of
the restarted window, not a fresh one. The bound is exact: one restart, at a
sweep no later than the member notice's cut-off (the later of the cap and the
offer's own deadline, or seven days after the offer), so no deadline is ever
later than the offer's original one or `min(cap, offer + seven days + one
window)`, whichever is later. The expiry and the restart both take lock(1)
and re-read, so they never both act on one offer: whichever goes second finds
the other's result. That leaves a gap, stated as a limit: a restart commits,
and its email then fails before its row, or a confirm or cancel commits
between the restart and the send. The first leaves a restarted offer
untold until the next sweep; the second sends an offer email for an offer
that has just moved on (the "No emails" switch is set without lock(1) too, so
the restart's read of it can be stale by a moment; the only effect is an
extended window for an email then withheld). A lapsed offer counts as never
told when its offer email's row is not told, whatever else remains (a
`FAILED` row at that moment, unless it may already have arrived
(`UNCONFIRMED` at the ceiling, ALP-1124; this includes one an officer's Try
again had requeued and nothing had sent again, because the lapse retires it to
the ceiling first and the first copy may still have arrived), or a bounce
reported for that email after `SENT`), when that row was never handed to the
mail server (`isNeverHandedOver`: the retry job retires it once the offer is
over, ALP-1141), or, with
no row, when its notice still stands or passed its cut-off unsent; an offer
made before #5433, which wrote neither, counts as told. Such a lapse sends no
"offer expired" email; the revert, the re-offer pass and its rotation are
unchanged (`INV-CAP-042`), so the member keeps their place and number and is
considered last for that one re-offer. Instead the officers are owed one alert
(owner decision D5, 24 Nov 2026), written in the revert's transaction in place
of the member's email, so a person can step in. An offer email must not be
replayed once its offer is over. The email retry job asks before it claims a
`waitlist-offer` row whether it is still wanted (`email/retry-still-wanted.ts`):
only while the booking is `WAITLIST_OFFERED` with the very offer the row is
for (`waitlistOfferMovedOn`, the rule the owed notices' sweep uses too), which
covers a confirm, a decline, a cancel, an admin force-confirm or return to the
waitlist and a re-offer alike (the complaint alert's rows are asked their own
question at the same place, #5568); otherwise it retires the row
(`retireReplayableEmailRow`, which moves it to the email-failure review queue)
and sends nothing. A row without this release's key, written by the release
before #5433, has no offer time in its id: it is replayed while it could be
the current offer's (the booking is offered and the row is dated no earlier
than that offer less `WAITLIST_EMAIL_LOOKBACK_MS`, two minutes for the
database and application clocks differing, the admin waitlist page's own
rule), and retired otherwise. Such an offer has no owed notice, so it gets no
restart and no "not sent" alert, and its lapse counts it as told. The lapse also retires a
replayable row inside its own transaction, before it decides who was told, so
the two agree. **Stated limit:** a replay the job had already claimed, between
its check and its send, still goes, stating the old deadline; at the lapse such
a row reads as the cron's, so the member counts as never told although the
email may then arrive. The lapse notices are delivered after the re-offer passes (a stop
during the sends costs no re-offer, and the markers cover a lost send), and
not at all to a lapsed member those passes offered the place again: the
statuses are read once more, outside any transaction, just before the sends.
**Blue-green limit:** if a release before #5433 expires an offer this release
made and never sent, it sends "offer expired" inline as before, and no
officers' alert is raised; and that release's retry job has no "still wanted?"
check, so during the overlap it can replay an ended offer's email.
It is `admin-waitlist-notice-unsent`, sent through the once-ever claim of the
offer email's own marker: if that email's past-cut-off step or a send that
did not reach the member already alerted the officers, the lapse sends
nothing, and the other way round. It runs through the once-ever takeover
(`sendAdminAlertOnceEverWithTakeover`) with a sent stamp of its own: a claim
whose alert went settles; one taken less than the waitlist wait ago may still
be in flight, so that attempt retries later; an older one with no sent stamp
(a holder that died, or whose alert reached nobody) is taken over and sent
once more. The sent stamp is written twice before giving up; **stated limit:**
if both writes fail, a later attempt takes the claim over and the officers may
get the alert twice.

Since #5469 a bounce marks `BOUNCED` only the email it names and a complaint
marks none (`INV-INT-044`). So a bounced offer email reads as never told (the
lapse alert as above); an offer email the member marked as spam reads as
told, and officers get the complaint alert instead (at a lapse its "offer
expired" email is attempted and refused, as the address is blocked); and a
member whose offer
email was delivered still reads as told when the address later draws a bounce
or complaint on another email. The limits are in
[Email Retry Lifecycle](#email-retry-lifecycle): an offer email marked by the
old rule, before #5469 or by the previous release during the switchover,
still reads as never told; and a bounced offer email that the report cannot
be matched to (no stored id and no original headers) keeps reading as told.
One more stated limit: an "offer expired" email that cannot be delivered
settles with no officers' alert: nothing is at stake, as the member is simply
back on the waitlist.
The member's booking page shows the live offer and its deadline whether or
not the email went.

## Bed Allocation Lifecycle

Known allocation source: `AUTO` or `MANUAL`.

```text
booking confirmed/paid -> auto allocation proposal
admin manually adjusts -> MANUAL allocation
admin approves -> approved allocation metadata set
admin previews + applies removal -> selected rows deleted; causal partner promoted
booking modified/cancelled/completed/deleted -> allocation reconciliation
exclusive whole-lodge hold SET -> allocation reconciliation (pure prune)
exclusive whole-lodge hold CLEARED -> allocation reconciliation (re-plan)
```

The exclusive whole-lodge hold is a first-class reconciliation trigger on BOTH
directions (ADR-001, #2285). A held booking implicitly occupies every bed, so it
owns **no** `BedAllocation` rows: reconciliation short-circuits on the
`wholeLodgeHold` flag (not the status — a held booking sits in an ordinary
bed-allocatable status), which makes the SET a whole-booking prune that creates
nothing, and makes any later reconcile of a still-held booking a no-op that also
self-heals rows an older lifecycle wrongly created. Clearing the hold makes the
booking ordinary again, so the same reconcile re-plans its guests through the
auto-allocator — beds may come back different, and other bookings' provisional
placements may be moved or unallocated by that re-plan. Both directions run
inside the exclusive-hold route's transaction, under the per-lodge capacity
lock, so the flag and the rows can never commit apart; a school approval that
grants exclusivity prunes the same way after stamping the hold. Every write path
additionally re-reads the bookings it is about to write rows for immediately
before the write, so a hold (or cancel, or soft delete) landing between planning
and writing cannot be undone by a re-insert.

Auto-allocation plans booking-first and whole-stay-first (issue #1677). Per
booking (capacity-holding first on the lifecycle path, then createdAt/id), the
planner runs three phases after an adult-coverage carve-out (Phase 0: a
minor-night without a party adult that night or an existing adult allocation is
reported `NO_BOOKING_ADULT` and removed from demand). The two live halves of a
split booking (#738) are one party here (`INV-CAP-009`, ALP-1354). Because the
member's half is placed before the other exists, and either can change later,
placing one half then places the other once if it has a minor's night without a
bed. An unpaid half waiting for an officer without being parked is placed too, as
it is when it is reconciled itself or by Run Auto Allocation: it holds no
capacity, and these provisional rows give it none (`INV-CAP-004`). The phases:

1. **Whole-stay in free space** — the first candidate room (rooms already
   holding the booking's allocations, or its linked half's when it brings a
   minor, then the requested room, then sort
   order) with enough free beds on EVERY night of the stay takes the whole
   party, with best-effort per-guest bed stability (one bed across the stay
   when possible, within-room bed switches otherwise).
2. **Whole-stay via displacement** (capacity-holding bookings on the lifecycle
   path only; #1387 preserved) — a room is feasible when free beds plus beds
   held by wholly-displaceable provisional bookings cover every night. The
   displacement UNIT is a provisional booking's entire visible stay: evicted
   bookings (newest first) are relocated whole to ONE other room (`MOVE`) or
   wholly unallocated (`UNALLOCATE`) — never night-split, never a MOVE/
   UNALLOCATE mix. This step never evicts the booking's own split half (step 3 may,
   for an adult only), and free beds that place as many guest-nights are used before parting a child from the adult of
   their linked half who shares their room (ALP-1354). A booking with an admin-approved night anywhere, or a stay
   extending beyond the load envelope, is never displaced.
3. **Per-night split fallback** — the legacy whole-night/split logic for
   bookings no single room can host, reported in
   `BedAllocationPlan.roomContinuityFallbackBookingIds`; held-booking
   displacement here still uses the whole-booking primitive. It searches other
   parties' provisional beds first; only when none can be taken may an adult take
   the bed of their own unpaid split half, and a minor never may (ALP-1354).
   Within a night
   (#1768): minors join rooms already holding the booking's adults, one adult
   then heads each further room with minors while adults last (family
   pairing), leftover adults spread first-fit, and remaining minors **overflow
   into rooms of their own** — the booking's adult count no longer caps how
   many rooms its minors may fill (pre-#1768 a school group with two teachers
   got exactly two rooms and stranded the rest as `NO_BED_AVAILABLE`). A
   booking created from a SCHOOL request (`isSchoolGroup`, derived from the
   origin or held `BookingRequest.type`) inverts the pairing preference:
   its adults room together (one room when they fit) and its students take
   their own rooms.

The selected lodge's `BedAllocationSettings` governs both the explicit board
run and this lifecycle reconcile (#2593). After placement count and the hard
school/age-mix rules, feasible layouts are compared lexicographically in the
saved top-to-bottom order: booking cohesion, stay continuity, requested room,
and direct-family cohesion by default. Any subset — including `[]` — is valid;
omitted settings use the default. The split planner executes at most 24
deterministic matching-layout candidates, including connected-family,
direct-group, direct-pair, capacity-aware high-affinity room packing, and
maximum-cardinality direct-edge pairing orders; whole-room, legacy, and
displacement trials are additional. This is a bounded
heuristic rather than a global optimum. Saving a different order is not a
lifecycle transition and rewrites no allocation: it changes only plans made
after the save.

**Cross-booking age-mix invariant (#1768, all phases and both placement
directions):** a room-night holding minors from booking X never also holds an
adult from a DIFFERENT booking — the planner neither places a minor beside
another booking's adult nor an adult beside another booking's minor,
displacement evicts a conflicting provisional booking whole (or deems the room
infeasible when it cannot), a relocated booking is never MOVEd into a
conflicting room-night (it is wholly UNALLOCATEd instead), and an occupant row
with no booking attribution conservatively blocks minors but not adults.
Persisted rows that already violate the invariant (manual moves, pre-#1768
plans) surface on the board as `MINOR_ADULT_MIX` warnings rather than being
rewritten — warning-only on the manual board is the intended function (owner
decision 2026-07-11), not a pending hard-block. The reviewed move (#2595) does
refuse the mix, with the same party rule (ALP-1360). Same-booking mixing is unrestricted — Phase 0 remains the
night-level adult-coverage rule, and minors-only ROOMS are allowed whenever
the booking has an adult on-site that night.

Two occupancies with no booking behind them feed this invariant as
attribution-less rows and so are covered by that last clause: a **custodian bed
hold** (#2286) and, since #2317, an **exclusive whole-lodge hold** — every
active bed of the held lodge on every held night, less the bed-nights a
custodian holds (`INV-CAP-038`, #2698), so the two sets are disjoint and a
bed-night is claimed exactly once. Both are tierless, so both
read as an adult: another booking's unaccompanied minors are kept out of the
rooms, and no name, booking id or age tier of the held group ever reaches the
planner. Neither can be displaced: neither has a row to move, and — because a
real allocation row may sit on the same bed on the same night, and planner
occupancy is keyed `bedId:stayDate` — the planner also pins those bed-nights as
permanently occupied, so evicting the co-located booking releases that
booking's claim and never the hold's.

Reconciliation widens its loads to the envelope of every booking overlapping
the reconcile range (`min(checkIn) .. max(checkOut)` union the range) so the
planner sees whole stays, while the set of bookings planned stays restricted
to those overlapping the original range (no cascade).

On the admin allocation board, every existing-chip drag/drop and nested
**Move to bed** choice opens one reviewed move dialog. The hovered date column
never changes an existing allocation's night. Pointer and keyboard interactions
name the destination and original night, then stop at confirmation; cancel sends
no request and restores focus. The current bed stays selectable so the admin can
review a person-wide consolidation or an all-noop outcome.

The dialog starts at `ALLOCATION_NIGHT` and may widen to `BOOKING_GUEST`, which
resolves every existing row for that guest on the booking (including sparse and
off-screen rows, up to 366) without creating any. Its read-only preview separates
changed and unchanged rows, exact NZ nights, approval-to-draft consequences,
shared-double promotions, and hard conflicts. Apply carries that scope plus the
anchor, destination and digest — never a target date — and takes global booking
`lock(1)`, the complete sorted lodge union, sorted member-lifecycle and
member-partner-link families, then deterministic allocation-row locks before an
authoritative re-preview. Cancellation uses the same global key, so a post-cancel
move cannot resurrect a row.

A matching apply writes every changed row with one guarded bulk statement,
preserving dates and making approved rows unapproved `MANUAL` drafts. Partner
promotions and their cross-booking causal audit attribution commit in that same
transaction. Any conflict or stale fact refuses the whole move; digest drift
returns a refreshed preview and requires a second confirmation. Unchanged rows
are never re-drafted, promoted, written, or audited, and an all-noop confirmation
succeeds audit-free. Bucket-to-board bulk placement keeps its older per-night
conflict semantics. The legacy allocation-id/destination request remains capped
at 31 rows for older callers but is no longer the board's existing-chip seam.

The board's "Run Auto Allocation" uses the same whole-stay planner without
displacement. Its displayed suggestions are only a preview: the action takes
global booking `lock(1)` then the selected lodge lock, authoritatively rebuilds
only after confirming that lodge is still active, then rebuilds the scoped
inventory/booking/occupancy/hold plan through that transaction and constructs
and inserts AUTO rows. A room or bed deactivated/retyped
after preview therefore cannot be written from the stale plan. The board raises
a stay-level `ROOM_SWITCH` warning when a booking's rooms change between nights,
plus a `MINOR_ADULT_MIX` warning on any persisted room-night that mixes one
booking's minors with another booking's adults (#1768).

**Range assignment (#2251).** "Assign range…" places ONE guest on ONE bed
across a range of any length — the board's 31-night window bounds the read, not
the write. The write is attempt-first (there is deliberately no dry-run/preview
step) and atomic: any blocked night refuses the WHOLE range, nothing is written,
and the refusal report names each blocked night in one of three distinct
categories — the bed is already allocated that night (naming the occupying
guest; a provisional occupant still counts, so nothing is silently overwritten),
the guest is not booked that night (a **bad request**, never a silent skip —
including a gap night of a non-contiguous stay, #713), or **the guest's own
booking** holds the whole lodge (ADR-001's short-circuit — a held booking owns no
per-bed rows, so the whole range is refused). Another booking's overlapping hold
is NOT a blocker here: it is surfaced on the board as a banner and an
`overlapsExclusiveHold` badge, exactly as it is for every other allocation path.
A second, explicit "assign the N free nights" action re-sends the exact night
list the report showed, and the server writes that set or refuses it with a fresh
report. When the report contains nights the guest is not booked on, that action
asks for an explicit confirmation first — naming how many nights are not part of
the guest's booking and will NOT be assigned, and how many will — so a partial write is never
one click away from a warning. Either way the operation records exactly one
`BED_ALLOCATION_RANGE_SET`
audit entry (`targetId` = the booking id, written inside the same transaction as
the rows) carrying the requested range, what was written, and what was refused —
as counts and night runs, without the other bookings' guest names, which stay in
the response to the admin. If the move stranded partners on shared doubles, the
same transaction adds ONE batched `BED_ALLOCATION_PARTNERS_PROMOTED` entry for
all of them (capped list + exact count + truncation flag) rather than one entry
per promotion, so a 366-night range writes a bounded number of audit rows as well
as a bounded number of statements; the single-night and bulk board paths keep
their per-promotion `BED_ALLOCATION_PARTNER_PROMOTED` entries. Range assignments
**auto-approve**: their rows land with `approvedAt`/`approvedByMemberId` stamped
rather than as drafts. Board single-night and drag placements are deliberately
NOT auto-approved — draft-vs-approved remains the suggestion-vs-confirmation
distinction. One consequence to state plainly: because
`isBookingBedAllocationLocked` is "at least one approved row exists" (#776), the
member's requested-room editing locks on the FIRST range assign, not at a later
confirmation step; the assign dialog says so before the admin commits. Manual
allocation of a whole-lodge-held booking is refused outright at the write
chokepoint, matching the lifecycle prune (#2285).

**Reviewed removal (#2594).** Removal is an explicit PREVIEW → APPLY transition,
not a one-click row delete. Preview writes nothing and classifies a non-empty
selection as Auto draft, Manual draft, and/or Approved within exactly one scope:
the anchored allocation, that person on that booking, the whole booking, or the
selected lodge's visible half-open window (maximum 31 nights). Person and
booking scope include matching rows outside the page; window scope does not.
The preview states category counts, affected bookings/nights, causal
shared-double promotions, and which bookings will have no approved row left and
therefore re-open requested-room editing.

APPLY must carry that preview's `v1:<sha256>` digest. Under global `lock(1)` →
the sorted immutable booking/anchor lodge locks → sorted selected/causal
allocation-row locks, it rebuilds the same state and refuses any historical
third-lodge anomaly. Drift produces a 409 refreshed preview and no
transition. A match atomically deletes every selected row, changes each
surviving causal shared-double occupant from second to primary, and records
`BED_ALLOCATION_REMOVAL_APPLIED` plus the bounded
`BED_ALLOCATION_PARTNERS_PROMOTED` audit when needed. There is deliberately no
edge from APPLY to auto-allocation: freed nights stay unallocated until a later
manual placement or explicit **Run Auto Allocation**. Preview requires
`bookings:view`; APPLY requires `bookings:edit`; the retired direct
`DELETE /api/admin/bed-allocation/allocations/[id]` is no longer a transition.
When only the opening row of a booking/person scope disappeared, the 409 preview
re-anchors to the lowest-id matching survivor; the current apply still writes
nothing, while a newly reviewed apply is no longer trapped on a dead row id.

Draft rows still arise constantly, which is why a confirmation step remains a
real affordance rather than a legacy one: board single-night and drag placements
create them, auto-allocation writes `source: "AUTO"` suggestions as drafts, and a
MOVE **re-drafts** an approved row (the upsert's update branch clears
`approvedAt`/`approvedByMemberId`). From inside a booking (#2252) those drafts
are approved with a **booking-scoped** approval: `approveBedAllocations` takes
`bookingId` as a first-class selector, sufficient on its own, so confirming one
booking can never stamp another booking's pending rows the way the `from`/`to`
form would. It carries the panel's ADR-003 lodge scope too, so the write scope
matches the lodge-scoped read the card displayed. That approval audits
`BED_ALLOCATION_APPROVED` with `targetId` = the booking id, so the booking's own
audit deep link finds it.

The room-request lock is therefore **two-way**, and the surfaces say so. No
un-approve action exists or is invented, but two paths can take a booking's last
approved row away and re-open the member's editor: the move re-draft above and
reviewed removal. The removal preview decides that from the booking's complete
approved-row set rather than the window on screen, because the panel pages a
stay longer than 31 nights and cannot see the rest of it. Approval, removal, and
member requested-room writes share the global serialization boundary and use
row locks/guarded predicates so a concurrent winner changes the authoritative
answer rather than crossing this transition stale.

To verify: approval status representation, conflict handling, per-night guest
uniqueness, room continuity and whole-booking displacement behavior, range
refusal categories and their single audit entry, and module-disabled behavior.

## Membership Application Lifecycle

Known statuses: `PENDING_NOMINATORS`, `PENDING_ADMIN`, `APPROVED`, `REJECTED`.

```text
application submitted -> PENDING_NOMINATORS
nominations complete -> PENDING_ADMIN
admin approves -> APPROVED -> member/setup/invoice path
admin refreshes pending nomination workflow -> PENDING_NOMINATORS with fresh links
admin replaces an unconfirmed nominator -> PENDING_NOMINATORS with a fresh link
admin rejects (fallback from PENDING_NOMINATORS or PENDING_ADMIN) -> REJECTED
```

On the `admin approves` transition each person (the applicant and every family
member) is either created new (default, unchanged) or **mapped onto an existing
member** — a link + field overwrite gated by a previewed, HMAC-token-bound
second check. Mapping recomputes the outcome from advisory-locked, reloaded rows
inside the approval transaction and 409s on any drift (row or recomputed value),
so concurrent approvals of the same target serialize. A mapped applicant with an
existing login keeps its auth; a mapped non-login applicant is promoted to a
login account; mapped family members never have auth/email rewritten. Mapped
targets that already hold season coverage are excluded from new subscription
billing, and a mapped applicant defaults the joining fee to skip. Approving with
no mapping decisions is byte-identical to the create-everyone path.

An admin may reject from either pending state, but `PENDING_NOMINATORS`
applications have non-destructive recovery first. The reminder cron renews each
unconfirmed nominator link weekly for up to four automatic reminders. The admin
member-applications screen can refresh all pending nominator links immediately,
resetting that four-reminder cycle, or replace an unconfirmed nominator with
another eligible member. Rejecting a `PENDING_NOMINATORS` application remains
the fallback withdrawal/clearance path; `REJECTED` is excluded from the
duplicate-application check, so the applicant can submit a fresh application
when needed. Approval stays restricted to `PENDING_ADMIN`.

To verify: duplicate applicant behavior, nomination expiry, setup invite
creation, Xero entrance-fee invoice path, reminder renewal, admin refresh,
nominator replacement, and email retry behavior.

## Seasonal Membership Type Policy

```text
built-in type seeded -> admin reviews policy -> type edited/reordered
custom type created -> active -> archived -> reactivated
built-in FULL or NON_MEMBER -> archive and booking-rule changes refused -> existing archive may be reactivated, existing wrong rule restored
member role backfill -> current-season assignment created if missing
type assignment preview -> apply-from date/reason saved -> audited assignment update
booking quote/create/modify -> resolve season assignment/default -> member rate, non-member rate, or block
subscription display/gate -> resolve season assignment/default -> required or not required
annual billing preview/confirm -> resolve stored season assignment or role-default row (active or archived) -> when billing is required, require effective fee or surface exception -> snapshot charge
```

The `FULL` and `NON_MEMBER` built-ins are also resolved directly by key, so they
remain in booking use even if an old row was archived. Admin editing refuses
archiving them and changing their booking behavior away from the built-in value;
reactivation and restoration to that value remain available (`INV-LIFE-093`).

Runtime booking paths resolve the policy for the booking season. `BLOCK_BOOKING`
stops owners or linked member guests with a structured policy error.
`NON_MEMBER_RATE` uses non-member nightly rates while keeping the stored member
identity. `NOT_REQUIRED` changes effective subscription lockout and display
without deleting raw subscription, payment, or Xero invoice history. Membership
type is the sole authority for the subscription-required answer (#2149): access
**role carries no exemption of its own**. `ADMIN` and `LODGE` accounts are exempt
only because — with no explicit season assignment — they resolve via the
role→default-type fallback to their own built-in `NOT_REQUIRED` types (`ADMIN` =
BLOCK_BOOKING, `LODGE` = MEMBER_RATE so the kiosk still books); a fee-paying
human holding the admin permission carries a normal REQUIRED type and owes a
subscription like anyone else. The optional assignment `applyFrom`
date is date-only metadata for mid-season changeover reporting and audit; the
guarded preview remains the required save path and existing future bookings are
not automatically repriced by a type or apply-from change.

An archived role-default row continues to govern existing members with no season
assignment. Booking keeps its synthetic built-in policy if that row is absent;
annual billing needs the stored type ID and an effective fee, so a missing row
or fee becomes an exception instead of a charge (`INV-MONEY-016`).

## Nomination Lifecycle

```text
nomination token created -> nominator opens token while signed in
token expires before confirmation -> weekly reminder issues a fresh token
four automatic reminders exhausted -> admin refresh or replacement path
token accepted -> nomination recorded
all required nominations complete -> application moves to admin review
token expired/invalid/wrong user/replaced -> safe error and retry/admin path
```

To verify: token fields, expiry, reminder counters, ownership checks, replaced
token rejection, and duplicate nomination prevention.

## Partner Invite Token Lifecycle (unregistered partner)

```text
create-group names an unregistered partner email -> single-use PartnerInviteToken minted (hashed at rest) + invite email
invitee opens claim link, not signed in -> routed to /join/apply (normal membership process), then back to the link
invitee signed in with a different email -> refused (invitation was sent to invitedEmail)
GROUP_CREATE not yet approved (group memberless) -> claim refused (group not available yet)
invitee signed in with the invited email, group approved -> ADULT_INVITE filed + accepted, token confirmedAt set (single use)
token expired -> claim refused; daily cron sweep hard-deletes expired rows
admin revokes -> token hard-deleted, claim link stops working
inviter cancels own declared-partner invitation from the profile Partner card (#1754) -> token hard-deleted (own createPartnerLink tokens, unclaimed only, audited)
```

To verify: hash-at-rest, single-use `confirmedAt` guard, email-match ownership
check, memberless-group refusal, expiry sweep idempotency, admin revocation,
and the member-side cancel scope (own, unclaimed, `createPartnerLink` only).

A token minted with `createPartnerLink` (#1742) additionally forms the
CONFIRMED `MemberPartnerLink` between inviter and claimer inside the claim
transaction — see Partner Link Lifecycle below. A business conflict skips the
link (audited) without failing the family-group join.

## Partner Link Lifecycle (declared Partner/Husband/Wife, #1742)

Known statuses: `PENDING`, `CONFIRMED`. Declined, withdrawn, and dissolved
links are hard-deleted (audit log keeps history), so the pair can re-form.

```text
member requests partner by email (registered login adult) -> PENDING + email to target
member requests direct parent/dependant as partner -> generic 201/no link for by-email; specific 422 for authorised member-id/admin paths
target confirms from profile -> CONFIRMED (one-confirmed-partner invariant re-checked under advisory lock; other PENDING requests involving either member pruned)
target confirms after direct parentage appeared -> 409, request remains PENDING, no success audit/email
target declines -> row hard-deleted (no email), initiator may re-request
initiator withdraws own PENDING -> row hard-deleted
the adult recorded as having confirmed a NO-LOGIN adult co-member's details declares them -> CONFIRMED in one step (no consent round-trip; "one login manages the family"). Gated on Member.detailsConfirmedByMemberId naming the initiator AND the pair still sharing a family group (#2284 re-anchored this off the FamilyGroupMember.role ADMIN value, which #2520 then dropped from the database outright — there is no rank on a family membership to re-anchor onto); the voucher pointer is self-assignable by any adult login co-member, so this is an equal-adults gate, not a group-lead privilege
admin assigns directly (admin member-detail card) -> CONFIRMED immediately, assignedByAdminId recorded; an existing PENDING for the pair is promoted; both members emailed unless the admin chose not to notify (#1769a)
unregistered partner claims a createPartnerLink invite token -> CONFIRMED inside the claim transaction (claim = consent); direct-parent conflict -> family join still succeeds, partnerLinkFormed false, direct_parent_relationship skip audited
either CONFIRMED partner removes the link -> row hard-deleted, other partner emailed
admin removes any link -> row hard-deleted, both partners emailed when it was CONFIRMED unless the admin chose not to notify (#1769a); a PENDING removal emails no one
CONFIRMED link deleted (either dissolve path) -> pair's FUTURE shared double-bed second-occupant allocations swept back to the awaiting-allocation queue in the same transaction (#1756; both bookings audited, admins alerted post-commit)
member deactivated / anonymised / re-tiered off ADULT -> same sweep, single-member scope (either side of the shared bed)
CONFIRMED link DROPPED by a member merge (the master already had its one confirmed partner) -> the merge's own validity-driven reconciliation instead of the sweep above (#2595): every future shared bed-night involving the master or the duplicate is re-judged against mayShareDoubleBedWith and only the ones that no longer qualify are swept, so the master's own still-confirmed share survives
```

To verify: canonical pair ordering (`memberAId < memberBId` CHECK), the
one-CONFIRMED-partner-per-member invariant (advisory locks + partial unique
indexes), ADULT-only + no-self-partner guards, direct-parent exclusion through
both parent columns and both partner statuses in either write order, pending pruning on confirm,
one outstanding outgoing request per member, the memberId-target
shared-family-group guard on the member API, and the stale-share sweep
invariant (#1756, extended to merge by #2595): no future `isSecondOccupant`
allocation may outlive its partner link or the active-adult precondition (see
`INV-CAP-010` for the #1756 sweep and `INV-CAP-030` for the merge form, both in
docs/invariants/booking-dates-and-capacity.md).

The direct-parent exclusion also has a transactional PostgreSQL backstop (#3271):
statement triggers on both parent columns and on every `MemberPartnerLink` status
maintain one canonical `MemberParentPartnerExclusion` count row per unordered
pair. The pair primary key serializes application writers and direct SQL. The
check rejects a state with both counts positive using a stable, non-identifying
error; deleting or moving the last source edge decrements the counts and a
deferred trigger removes an empty pair row. This table is derived internal state,
not a second relationship API or an operator-editable record.

## Member Guest Consent Lifecycle ("+ Add Member Guest", #2305 / MG2 #2307, MG4 #2309)

Known `BookingGuest.consentStatus` values: `null`, `PENDING`, `CONFIRMED`,
`DECLINED`, `EXPIRED`. **`null` is the dominant state and always will be** —
every non-member guest, every family-scope guest (owner decision D-6), every row
written before this feature existed. `null` is *consent-free*, not
*consent-given*, and the two must stay distinguishable forever: `CONFIRMED`
means somebody said yes, `null` means nobody had to be asked.

```text
add, module ON, cross-family, member acting, approvalRequired=true (the shipped default, D-3)
    -> PENDING + consentRequestedAt + consentExpiresAt = min(now + N days, the day before check-in), floored at +2h; the target or their delegate is emailed
add, module ON, cross-family, member acting, approvalRequired=false (notify-only opt-down)
    -> CONFIRMED with NULL requestedAt/respondedAt/respondedBy/expiresAt ("auto-confirmed, never asked"); the target is told, not asked
add, module ON, cross-family, ADMIN acting (on-behalf, admin booking-copy, pipeline)
    -> CONFIRMED + consentRespondedAt + consentRespondedByMemberId = the acting admin (MG4-D-a, brought forward); always notify
add, family scope, or module OFF
    -> all five columns NULL (D-6, unchanged; module OFF refuses a cross-family add with the byte-for-byte pre-feature error)
booking copy of an existing cross-family guest
    -> re-stamped against the copying admin; consent is NOT transitive across bookings

PENDING -> CONFIRMED   the target, or a delegate the resolver accepts (D-5/D-10); respondedAt + respondedBy recorded; bed allocations reconciled post-commit; the booking's promo codes re-priced in the same transaction, a paid reduction returned in full the way it was paid (#3827, D-3813-5)
PENDING -> DECLINED    same actors; then the SHARED removal path (never a second delete)
PENDING -> EXPIRED     the nightly sweep, when now >= consentExpiresAt; then the shared removal path, electing account credit (D-15); respondedBy stays NULL because nobody decided
waitlist offer accepted at another lodge (`INV-GUEST-021`), the NEW booking's row:
    PENDING -> PENDING, same deadline (at least 2h); CONFIRMED -> as a new member add; DECLINED / EXPIRED / null -> unchanged
PENDING -> EXPIRED     also the entry that accept cancels, and the new booking a moved price undoes; in the cancelling transaction, telling nobody
CONFIRMED              terminal. D-13: no later modification of the booking re-opens it, in either policy mode
DECLINED / EXPIRED     terminal, and normally GONE — see below

any state -> (row deleted)   the booker or an officer takes the guest off the booking, or the
                             booking-request approval substitutes somebody else onto the row.
                             The member is told once (member-guest-request-withdrawn); the
                             consent record goes with the row. NOT a status transition.
```

**A soft-deleted booking answers nothing at all, and that outranks every
PENDING edge above** (#2700, `INV-ADDPAY-035`). `respondToMemberGuestConsent`
refuses before any transition is attempted, for **every** actor — the target and
an accepted delegate alike — so `PENDING -> CONFIRMED` and `PENDING -> DECLINED`
are both unreachable once the club has deleted the booking. Nothing is recorded:
no claim, no bed reconcile, no hosting-queue drain, and no email to the booking
owner about a record the club has deleted. The refusal is asserted twice — once
unlocked to answer cheaply, and again inside the transaction under
`pg_advisory_xact_lock(1)`, which is the same key `softDeleteCancelledBooking`
takes, so a deletion committing between the two reads is serialised behind the
consent transaction and seen. The nightly `PENDING -> EXPIRED` sweep is
unaffected; it is not an answer.

**No EDIT transitions this machine, and that is owner decision D-13 rather than
an omission.** Changing a booking's dates, its lodge, its price, or the rest of
its party leaves every consent column of an already-consented guest exactly as
it was — not rewritten to the same value, but never touched. There is no
`CONFIRMED -> PENDING` edge and no re-consent path anywhere in the edit,
modify-quote, modify-plan, copy or pipeline code, and a test asserts the
absence rather than the presence. So a booker may stretch a two-night stay a
member agreed to into a ten-night one and that member is neither asked nor told;
their only exit is self-removal, which D-14 may itself refuse. The two ticks
compound, and the compound outcome is stated here and in
`docs/DOMAIN_INVARIANTS.md` so a reader meets it as a decision rather than as a
surprise.

**Leaving the machine is not the same as moving inside it.** A guest row can
disappear at any state — the booker removes them, an officer withdraws a request
nobody has answered, the booking-request approval swaps a different member onto
the row — and none of that is a status transition, because the row and its five
columns are deleted together. What the member gets is one message saying they are
no longer on the booking, from whichever surface did it. A decline and a lapse
are the two cases that do NOT use it: each already has its own message for the
same event, and sending both would give one person two explanations.

**Every transition is a status-guarded `updateMany`** (`WHERE id = ? AND
consentStatus = 'PENDING'`). A zero row count means somebody else won, and then
there is **no email, no removal, no bed write, no audit entry** — which is what
makes double-approve, approve-after-expire, decline-racing-the-sweep and two
delegates answering at once all resolve to one winner and one set of effects.

**Why `DECLINED` and `EXPIRED` rows are usually invisible.** The shared removal
path deletes the guest row, so a successful decline leaves no `DECLINED` row
behind; the durable record is the audit entry and the outcome email. The
persisted status earns its keep in exactly one case: **the claim succeeded but the
removal was refused.** That row is *blocked* — still holding a bed, needing a
human — and appears on the admin exception list. Owner decision **D-14** makes
this reachable on purpose: the ordinary self-removal blockers apply to a member
who never consented, so a decline can be refused. Owner decision **D-15** keeps
the list short by electing account credit on the sweep, so an ordinary paid
booking always releases; only four reasons reach the list (last guest,
quote-priced, a status that forbids guest changes, check-in already started).

**A refused removal is TWO writes, and it has to be.** The shared removal path
deletes the guest's chore assignments and the guest row *before* its last two
gates run, so a refusal caught inside the transaction and returned as a value
would let Prisma commit a half-completed removal — the row gone, the price never
recalculated, no credit, no bed reconcile, and no blocked row for the exception
list to show. The refusal is therefore THROWN out of the transaction, which rolls
all of that back, and the terminal status is written afterwards by a separate,
minimal transaction over the row the rollback restored. That second write reuses
the same status-guarded claim, so a sweep that legitimately claimed the row in
between wins and the caller reports `ALREADY_RESOLVED` with no side effects.

To verify: the status-guarded claim in `member-guest-consent-service.ts` (a bare
`update` by id breaks a concurrency test); the two-lock order (global
`pg_advisory_xact_lock(1)` for money/status, THEN the per-lodge capacity lock);
read-key → lock → re-read, including the sweep's re-assertion of
`consentExpiresAt` on the fresh row under the lock; the expiry clamp landing on
the day BEFORE check-in (clamping to check-in itself would fire on a morning the
removal path already refuses as `STAY_NOT_FUTURE`); the `consentAuthority`
parameter authorizing exactly one guest id and only once that row already carries
its terminal status; and `OPERATIONALLY_PRESENT_GUEST_WHERE`, which must match
`null` and `CONFIRMED` and nothing else (see docs/DOMAIN_INVARIANTS.md, "Member
guest consent").

## Lodge Induction Lifecycle

Known induction statuses: `DRAFT`, `IN_PROGRESS`, `COMPLETED`, `VOIDED`.
Known workflow kinds: `NEW_MEMBER`, `HUT_LEADER`, `YOUTH_TO_FULL`,
`RE_INDUCTION`.

```text
admin/application creates induction -> assigned signers review checklist
signer records overall Pass -> sign-off count increments
required sign-offs reached -> COMPLETED
admin override -> COMPLETED
trusted legacy baseline -> NEW_MEMBER COMPLETED (ADMIN_OVERRIDE)
admin void -> VOIDED
```

Checklist templates are versioned and active per workflow kind, so a Hut Leader
Induction can use different checklist wording from a New Member Induction.
The trusted legacy baseline transition is the guarded, dry-run-first exception
for an authorised pre-register history (#2361). It creates a new row only for
an active, non-archived, non-cancelled real-member row (`USER` or `ADMIN`) in a
configured person age tier who has neither an open workflow nor a completed
induction of any kind. Login is not required, so non-login dependants remain
included; `LODGE`, `NON_MEMBER`, and `SCHOOL` rows are excluded. It preserves
all existing rows and creates no signers or sign-offs. All new rows use the
same supplied, non-future New Zealand date for `inductionDate` and
`completedAt`, record the Full Admin actor and stable provenance, and commit
atomically. An open `DRAFT` or `IN_PROGRESS` row visible under the direct-DML
table lock blocks the entire apply; a repeat apply is a no-op. The required
operator freeze protects the wider member population from the final dry run
through apply. `N/A` members are reported but never transitioned.

Completing a `HUT_LEADER` induction sets the member's hut-leader eligibility
flag. Actual `HutLeaderAssignment` rows remain separate dated roster/coverage
records and are not created by induction completion.

`HutLeaderAssignment` has **no state machine of its own** and gains none from
the custodian bed hold (#2286): it stays a stateless dated record whose
Upcoming / Active / Past reading is derived from `startDate`/`endDate` against
today. Adding, changing or clearing its optional `bedId` is a plain field edit —
the held bed is computed from the row on every query, so shortening, extending
or deleting the assignment returns the bed with nothing to reconcile. The same
is true of the whole-lodge-hold exclusion #2698 added: a hold's represented bed
set is derived from the live custodian holds at read time and stored nowhere, so
adding or removing a bed hold moves a bed-night between the two sets with no
state to migrate. What #2698 does add is a WRITE-time question, not a state: a
bed hold created or changed over nights an existing whole-lodge hold covers is
refused with `409 CUSTODIAN_OVERLAPS_WHOLE_LODGE_HOLD` until the officer accepts
it explicitly, and the acceptance and the assignment commit together. Deleting
an assignment now runs under the lodge capacity key, because it widens every
overlapping hold's represented set.

## Membership Cancellation, Archive, And Delete Lifecycle

Known request statuses: `REQUESTED`, `APPROVED`, `REJECTED`, `WITHDRAWN`,
`COMPLETED`.
Known participant statuses: `REQUESTED`, `PENDING_CONFIRMATION`, `DECLINED`,
`APPROVED`, `REJECTED`, `CANCELLED`, `REJOINED`.
Known lifecycle action statuses: `REQUESTED`, `APPROVED`, `REJECTED`.
Known lifecycle actions: `ARCHIVE`, `DELETE`, `UNARCHIVE` (always `APPROVED`).

A departure has an explicit calendar day (`Member.leavingDate`, #4457).
Single and bulk deactivation, cancellation approval, archive approval and
account anonymisation write it alongside `active = false`; an inactive member's
known departure is preserved through later cancellation or archive. A cancelled
CSV import stays undated: its cancellation day is history, not a leaving date,
so an officer records one before retention can count. Reactivation clears the date
so a later departure starts a new retention period. A routine save of an
already inactive record never infers a missing historical date, and the nullable
migration backfills nothing. Officers can set or correct the known date in the
member detail page's Contact group; active members and future departure dates
are refused. Automatic retention excludes every inactive member without a date.

```text
cancellation requested -> participant confirmations -> admin review
admin approves -> local account/family changes -> Xero cancellation queued -> completed
admin rejects/withdraws -> request closed without lifecycle mutation
archive/delete requested -> second-admin review -> approved/rejected
delete approval -> eligibility re-check -> hard delete only when safe
archived -> Full Admin unarchives (reason, one step) -> cancelled, not archived | 409 (deleted, not archived, pending archive or delete request) | 403 (not a Full Admin)
```

Unarchive (#5540) is the archive's one reverse edge; cancellation has none.
A Full Admin clears it from the member page's Lifecycle card
(`POST /api/admin/members/[id]/lifecycle/unarchive`), under the member's
`member-lifecycle:` key, with a guarded claim on `archivedAt`. Only the archive
columns change: the member stays cancelled, inactive and login-off, keeps their
leaving date, and gets back no family link. No email and no Xero call. It
writes an `APPROVED` `UNARCHIVE` lifecycle row (the admin as requester and
reviewer) and a `member_lifecycle.unarchived` audit row; the `ARCHIVE` row
stays, so the page's Archive history shows every cycle. An `UNARCHIVE` row is
never a request to review: the list API accepts only `ARCHIVE` and `DELETE`.
See [`INV-LIFE-013`](invariants/membership-lifecycle.md#inv-life-013).

Surfacing (#1938): ARCHIVE requests are reviewed on
`/admin/membership-cancellations`; DELETE requests are reviewed in the
"Admin-initiated deletion requests" section of `/admin/deletion-requests`. Both
badge the sidebar. The DELETE review enforces separation of duties — a
different admin than the requester must approve/reject (server 403 on
self-review); the queue disables the requester's own buttons to make the rule
visible. The list API (`/api/admin/member-lifecycle-action-requests`) takes an
`action` of `ARCHIVE` (default) or `DELETE` and maps the page-filter status
`PENDING` onto the lifecycle `REQUESTED` state.

Entry eligibility (#2383, #2391): a cancellation request — raised by an admin
from the member page, or by the member themselves from the **Membership
Cancellation** panel in their own profile — is accepted for any account holder
— every member whatever admin access they hold, and organisation/school
accounts — and refused only for the lodge kiosk device login and
booking-request contact records, which hold no membership. The kiosk is
recognised by the record's whole classification, so a person who merely also
holds the lodge tools stays cancellable. One rule,
`isMembershipHolderRecord`, shared by three call sites: the admin-raised server
route, the admin member page's gate, and (since #2391) the member-raised route
in `loadCancellationCandidates`, which applies it both to the requester and to
every candidate in the family list. The member-raised route adds exactly two
further conditions, and they are about being able to operate your own profile
rather than about the class of account: the requester must be `active` and
`canLogin`. Approval is where
the admin-account guards bite: a privileged target needs a Full Admin approver,
and the last active login-enabled Full Admin can never be cancelled, both
evaluated inside the approval transaction. A self-raised cancellation is
allowed but cannot be self-approved — including one raised from the profile
panel, where the requester is recorded as the member themselves. See
[`membership-lifecycle.md`](invariants/membership-lifecycle.md) and
[`CANCELLATIONS.md`](CANCELLATIONS.md#who-can-be-cancelled).

Approval blockers (#2392): `loadMembershipCancellationBlockersByMemberId` is the
single entry point for "why can this not be approved yet", and it now answers in
two parts — future owned bookings / guest appearances (local), and unpaid Xero
invoices on the member's contact. The invoice half runs only when
`xeroArchiveContactsOnCancellation` is on AND the member has a linked
`xeroContactId`, because those are exactly the conditions under which approval
archives a Xero contact; otherwise no Xero call is made. That setting is read
through `loadMembershipCancellationSettingsStrict`, so a failed read is an
unknown (the check runs) rather than a silent "off" (the check is skipped) —
the ordinary loader degrades to defaults whose archive flag is false. "Unpaid" means
AUTHORISED or SUBMITTED with `AmountDue > 0` (the finance dashboard's own open-
invoice definition), across ACCREC and ACCPAY, minus the member's current-season
subscription invoice when the approval is itself STILL about to credit it IN
FULL — mirroring `queueApprovedMembershipCancellationXeroOperations`, which would
otherwise deadlock the ordinary unpaid-subscription cancellation. That predicate
is `excusesUnpaidInvoiceBlocker` from
`loadMembershipCancellationSubscriptionCreditPlansByMemberId` (#2400), the same
module the credit note consults, so the exclusion set is exactly the set the
approval clears: an invoice that will NOT be credited — because it still covers
other members who have not been cancelled, or because its credit-note operation
has already had its single run and skipped — blocks like any other, or the
archive would take a Xero contact with a live balance out of circulation. The
recorded-outcome half is what makes the archive re-check safe: by the time it
runs the credit note has settled, so recomputing "would this credit in full?"
would answer yes for a whole cancelled family and excuse an invoice nobody is
going to credit (#2400 review). If Xero cannot be
reached the check FAILS CLOSED: the participant gets an
`invoice_check_unavailable` blocker (`disconnected` / `rate_limited` /
`unavailable` / `invalid_request` / `too_many_invoices`) and the approval is
refused, because an unknown answer is not "nothing owing". `invalid_request`
(Xero 400/404 — usually a contact merged or deleted there) and
`too_many_invoices` are the NON-transient ones and are worded as such; every
failure message names the archive-setting escape hatch. Contact ids are chunked
40 to a `getInvoices` call, and hitting the `MAX_INVOICE_PAGES` cap raises
`too_many_invoices` for the batch rather than returning a truncated list — Xero
orders a batched read `DueDate ASC` across all its contacts, so a truncated
result could otherwise leave a quiet contact looking clear. The review queue
reads through a 60s in-process memo; the approval guard always passes
`freshInvoiceCheck` so a decision is never taken on a cached answer, and
failures are never memoised. Because the archive is an outbox operation drained
later, `syncXeroMembershipCancellationContact` re-runs the same check `fresh`
immediately before archiving and DEFERS (fails for retry, like the credit-note
guard) if anything is owing. The QUEUE RENDER is additionally scoped (#2402):
`getAdminMembershipCancellationRequests` asks about participants satisfying
`isMembershipCancellationParticipantAwaitingApproval`
(`membership-cancellation-approval-readiness.ts`) — the conjunction of both
approval guards' own preconditions, held in agreement with them by test, and the
same predicate the queue page's Approve button is enabled off, so the button is
never live on a row whose check did not run. The BOOKING half loads for that set
regardless of viewer. The INVOICE half additionally requires
`viewerCanApprove`, which the route resolves from the same `membership: edit`
requirement the review endpoint enforces, and is declined via
`loadMembershipCancellationBlockersByMemberId`'s `invoiceCheck: "skip"` (default
`"run"`, so omission is fail-closed). A declined participant is serialized with
`invoiceCheckSkipped: true` so the queue states that the money check did not run
rather than rendering an absent panel that reads as "nothing owing"; the
shared-invoice notice and its credit-plan read are skipped with it, because its
`blocksApproval` field is derived from the invoice blockers. Approval and
archive-time checks are unaffected. See
[`CANCELLATIONS.md`](CANCELLATIONS.md#unpaid-invoices-block-approval).

Shared subscription invoices (#2400): one Xero invoice covers every member of a
family or billing group, and `xero-subscription-invoices.ts` stamps its id on
each covered `MemberSubscription`. `createXeroMembershipCancellationCreditNote`
credits `amountDue` — the WHOLE remaining balance — so it now raises the note
only when the leaver is the last covered member still with the club. "Covered"
is the union of the subscription invoice link and the charge's ACTIVE
(`releasedAt IS NULL`) coverage claims, because those two records can disagree
and an uncertain covered set must not authorise wiping a balance; a covered
member drops out of it once `Member.cancelledAt` is set, so approving a whole
family one participant at a time leaves the LAST approval to credit the invoice
in full. Otherwise the operation completes SUCCEEDED with
`skipped: shared_invoice_covers_remaining_members` and no Xero call is made at
all — the check runs before the client is authenticated, and after the
existing-credit-note lookup, so a partially-completed run still finishes its
allocation. The determination is made afresh at each moment it is acted on
(approval gate, then the credit note itself), never snapshotted at request time.

Once that gate passes, the run takes a durable per-INVOICE claim before its first
Xero call (`XeroObjectLink`, role
`MEMBERSHIP_CANCELLATION_CREDIT_INVOICE_CLAIM`, inserted with `skipDuplicates`),
because several siblings' cancellations can reach the same "nobody else is
covered" state and the outbox claims per operation, not per invoice. A run that
loses the claim performs no Xero call and completes SUCCEEDED with
`skipped: invoice_credit_claimed_by_other_cancellation`; the holder's own retries
proceed. Where a cancellation credits nothing AND no member the invoice covers is
left with the club — the whole-family case whose last leaver has a PAID
subscription — the operation records `sharedInvoiceLeftUncredited` and an admin
alert names the invoice, so a balance nobody will ever credit is not left silent.
See [`CANCELLATIONS.md`](CANCELLATIONS.md#shared-family-invoices) and
[`CONCURRENCY_AND_LOCKING.md`](CONCURRENCY_AND_LOCKING.md).

To verify: financial blockers, future booking blockers, family cleanup, Xero
group/archive behavior, and email visibility.

Direct import into the cancelled end-state (#1946): the admin member CSV import
accepts an optional **Cancelled Date** column. A row with a cancelled date is
created directly as a cancelled member — `active = false`, `canLogin = false`,
`cancelledAt` = the given NZ date-only value, `cancelledReason` and
`cancelledViaRequestId` null (no `MembershipCancellationRequest` exists for a
legacy import). This produces the same terminal member fields the normal
approval transition writes, minus side effects: the import sends no cancellation
email and queues no Xero cancellation operation (a freshly imported member has
no Xero contact to cancel), and never sends a setup invite. A cancelled import
row does not claim the login for a shared email (an active member keeps it), and
a cancelled date in the future is rejected (mirrors the flow's `cancelledAt =
now`). Because the import only ever creates members and skips a row whose
email+name identity already exists, it cannot cancel an existing active member —
that remains an admin cancellation-flow action, with its blockers, confirmations,
and Xero handling. The import establishes no family links, so there is no
cross-row cancellation cascade between a cancelled primary and active family
rows in the same file; each row's status is independent.

## Family And Dependent Lifecycle

```text
family group created -> dependents/adults linked
adult invitation/request -> pending -> accepted/rejected
member creates group -> memberless FamilyGroup + PENDING GROUP_CREATE (+ bundled child requests) -> admin approve (ADMIN membership created, partner ADULT_INVITE auto-filed) | reject (bundle cascade-rejected, group stays inert)
create-group names an unregistered partner email -> single-use PartnerInviteToken minted + emailed (see Partner Invite Token Lifecycle) instead of an invitedMemberId
create-group marks the named partner as a declared partner (#1742) -> registered partner gets a PENDING MemberPartnerLink request; unregistered partner's token carries createPartnerLink (see Partner Link Lifecycle)
dependent inherits email or has explicit email inheritance source
parent link requested -> parent is active + not archived + not an organisation account (ANY age tier) -> ancestors(parent) + 1 + descendants(child) <= 3 links -> linked | 422 (parent inactive/archived/organisation) | 422 (four-generation cap) | 422 (would close a family loop) | 422 (PENDING or CONFIRMED direct partner pair)
dependent inherits email -> the chosen parent themselves, if adult + not archived + not cancelled + real address + not themselves inheriting -> record that parent as the CHOICE and derive the effective pointer from it | 422 (that parent cannot receive club mail). One hop only since #2716: no walk, and no fallback to a grandparent.
family removal/cancellation/delete -> relationship cleanup while preserving history
cancellation approved for a middle generation -> its dependants' links cleared, NOT re-parented -> detached members named in the response and the audit log
```

A `CHILD_REQUEST` whose family group still has zero memberships (a bundled
group-creation child) cannot be approved until the `GROUP_CREATE` request for
that group is approved first (422 guard).

A parent link may be recorded at **any age tier** (#2282): a 16 or 17 year old
can genuinely be a parent, so recording the relationship is age-blind while
every responsibility function — the contact of record for a dependant's mail,
details confirmation, booking delegation — stays gated on an active adult, none
of which consults the parent link. A dependant of a non-adult parent therefore
inherits from **nobody** (#2716) — the address does not travel past them to a
grandparent — and the admin member page says so before the dependant is added. Organisation and school ACCOUNTS are
the one exclusion, and it is by role rather than by age tier: they are not
people, and `NOT_APPLICABLE` is the age-exempt tier that age-exempt humans carry
too.

Family links run to at most **four generations** (great-grandparent →
grandparent → parent → child) and two parents per member, checked symmetrically
at link time so the verdict does not depend on the order links were created in.
See `docs/DOMAIN_INVARIANTS.md` → parent/dependant links for the rule, the
writers that enforce it, and the direct-parent-only email inheritance that goes
with it (`INV-LIFE-047`).

To verify: non-login adult confirmation, dependent age-up behavior, inherited
email changes, the four-generation cap and its cycle guard at depth, direct-
partner exclusion through both parent columns and both partner statuses, blocked
request/application recovery without partial membership or notification side
effects, database-trigger recovery after unlink/delete, and Xero contact
synchronization.

## Email Retry Lifecycle

Known email log statuses: `QUEUED`, `SENT`, `FAILED`, `BOUNCED`,
`SKIPPED_NO_EMAILS`, `SKIPPED_NON_PRODUCTION`.

`SKIPPED_NON_PRODUCTION` (#3035) is the environment-safety suppression: this
installation is a confirmed copy, so nothing was transmitted and no provider was
contacted. It is TERMINAL and the retry cron never selects it — that job filters
on `FAILED` alone. An installation whose role nobody has declared, and a live
installation that has declared a local capture mailbox, both land on `FAILED`
instead, carrying a `deliveryBlockReason`: those are configuration faults, so they
stay retryable and go out by themselves once the deployment is corrected —
PROVIDED the row still holds a rendered body. It does not for the
`SENSITIVE_EMAIL_LOG_TEMPLATES`, nor for any message whose logged recipient is
redacted, because a live sign-in link, a door code or a payment link must not sit
at rest; and the retry cron selects only rows that still hold one. Such a row is
therefore written AT the retry ceiling (`attempts = 3`, the one constant
`EMAIL_RETRY_MAX_ATTEMPTS` in `src/lib/email/retry-selection.ts`), which drops it
out of the retry query and into the operator's email-failure review queue, and
its `errorMessage` says so rather than promising it will self-heal. The queue cannot resend it: it says why
on the row and links its booking or member, and the officer sends a fresh
message from there (or from Token Email Recovery for its three templates). For
the three booking emails below whose booking still exists, the row links
straight to that booking's fresh-copy section instead.

An exhausted `FAILED` row that still holds a body can be handed back to the
cron with **Try again** (#4963): one status-guarded `updateMany` (id, `FAILED`,
`attempts >= 3`, `RETAINS_REPLAYABLE_EMAIL_BODY`, and not a booking-scoped
template with no `bookingId`, which the cron retires on sight with its body kept,
#2258) sets `attempts` to one below the ceiling (2) and dates `lastAttemptAt` past the backoff, then
writes an `email.failure.requeued` audit row. A row naming a booking that has
since been deleted is refused before that write (`EmailLog.bookingId` has no
foreign key, and the cron would read the missing booking as nothing suppressed
and send). A press that matches nothing (another press won, the cron sent it, or
no requeueable body is left) is refused with 409 and writes no audit row. The
route never sends: the cron's next run selects the row and re-runs its suppression, No-emails
and authority checks before its guarded claim. `deliveryBlockReason` is left for
that run's terminal write to clear. Archive and Try again are both audit rows,
and the newer of the two decides whether the row shows as archived; an archive
older than the row's `lastAttemptAt` (one that raced a Try again and lost to the
cron's next failure) does not count. Pinned by
`email-failure-requeue.test.ts` and, against a real database,
`email-failure-requeue.realdb.test.ts`.
A copy that has explicitly declared a capture mailbox transmits into it normally
and its rows are ordinary `SENT`.

A `QUEUED` row a crash strands is settled by the retry job (#5298,
`INV-INT-043`). `EmailLog.handoverState` records how far the send got: the
sender writes `PENDING` with the row, and moves it to `STARTED` with one guarded
`updateMany` (id, `QUEUED`, `PENDING`, attempts 1) before it calls the mail server; a lost
or failed claim sends nothing (`handover_lost`). A null `handoverState` means the
previous release wrote the row. The mail server offers no idempotency key or delivery
confirmation, so a row that may have reached it is never re-sent automatically. Each
other write the sender makes to its row is guarded on the row still being its own
(`PENDING` before the claim, the claim's `STARTED` after it), so a sender that stalls
past the threshold cannot undo the sweep. A deferred email (`deferDelivery`) is
recorded `FAILED` for the retry job to send, and the sweep reads only `QUEUED` rows, so
it is not swept until the retry job has claimed it. Its sender still writes the outcome
of its own checks ("No emails", a blocked address, the environment), guarded on the row
being unclaimed (`FAILED` at attempts 1, body kept), so one that stalls past the
15-minute backoff cannot write over a row the retry job has taken, or put one it has
sent back to `FAILED` to be sent again (#5616).

The retry job is guarded the same way (#5569). Its claim also writes `STARTED`; every
write after the claim (a replay's SENT or FAILED) is guarded on the row as the claim
left it, and every write before the claim (a blocked address, "No emails", a booking
email with no booking) on the row as the job read it. A late SENT that matches nothing
is only logged, as the email went out. It stores no mail-server id on the row, so a
bounce report about that copy matches no row, and the id is in the log. A report from
SES still blocks the address. One read from the club's bounce mailbox (#5517,
`INV-INT-048`) blocks an address only through the row it matches, so it changes
nothing. A slow re-send that overlaps an officer's Try again can still reach the
member twice, and the queue warns the officer of that before Try again.

A Try again on an `UNCONFIRMED` row that fails puts the row back as it was: `FAILED` at
the ceiling and `UNCONFIRMED`, with the new attempt's error (ALP-1121). The claim wrote
`STARTED` over that state, so the job restores it from the row as it read it, and the
claim is guarded on `handoverState` as well, so that reading is never out of date. One
interrupted again is left `QUEUED`, and the next sweep flags it `UNCONFIRMED` as before.
A Try again this job withholds for "No emails", or stops for a blocked address, before
its claim leaves `handoverState` as it is, so the row still says the first copy may have
arrived (ALP-1141). A bounce report that names the row's own message clears it
(`markEmailBounced`). A row cut off mid-send normally stored no message id, so a report
about that first copy matches no row and the mark stays.

Five templates are asked whether they are still wanted before this job sends them
(`email/retry-still-wanted.ts`): `waitlist-offer`, `waitlist-offer-blocked`
(`INV-CAP-047`), `booking-lodge-full-cancelled` (ALP-1376), `admin-email-complaint`
(#5568), and `booking-change-payment-request`, the payment request of a booking
edit the member was not emailed about (`INV-LOCKOUT-073`). The edit sends that
request itself, straight after its commit, so the check applies only to one whose
first send failed or was interrupted. This job re-sends it only while the booking
still owes exactly what it asks for
(`silentEditPaymentRequestStillWanted`): the booking is live, no cash or outside
settlement is recorded, no later change raised it, the amount due is unchanged,
no money is on its Xero invoice (a live read, then recorded payments), and that
invoice is not voided and shows at least the amount asked still due.
Otherwise the row is retired where it stands: `FAILED` at the ceiling, its reason
on Admin -> Help & system -> Email Deliverability. While Xero cannot be read, or
does not answer within 30 seconds (its client has no time limit of its own, and a
stalled run would stop every later one), the
row is left as found for the next run, for one day from when it was written, then
retired. Stated limit: when a first send fails, and a later edit that changes what
is owing commits before this job runs, the first request is retired. Nothing
replaces it unless that edit is an increase on the same primary invoice; the reason
tells an officer what to check. An edit or payment that lands between this check and the send is not
seen, so that one email can still state the old amount. Pinned by `silent-edit-payment-request.test.ts` and
`ib-unlinked-fee-ask.realdb.test.ts`.

Before it selects, each run takes up to 50 rows `QUEUED` for more than 30 minutes (or
`replayInFlightWindowMs()` if longer) and less than 7 days, each with a write
guarded on the row as read:

- `PENDING` at attempts 1, body kept: back to `FAILED`, attempts unchanged, and
  replayed with its usual checks by the same run, or a later one when 50 older
  failures fill that run's batch;
- `PENDING` at attempts 1, an alert its owner sends again when nobody got it
  (`isOwnerRetriedAlertTemplate`: #4669's caller-retried alerts, and the
  takeover alerts, whose owner takes a held claim with no sent marker over):
  released to that owner, `FAILED`
  at attempts 1 with no body, and not sent by the retry job. When another
  recipient did get that alert, or the retry job holds another recipient's
  copy, its owner has stopped, so
  `sendUnmuteableAdminAlert` or `sendAdminAlertTo` fails the lost copy with its body kept before it
  returns (`handLostHandoversToTheRetryJob`) and the retry job replays it;
- `PENDING` at attempts 1, no body: `FAILED` at the ceiling, "never sent";
- anything else (`STARTED`, null, or attempts above 1): `FAILED` at the
  ceiling and `UNCONFIRMED`, never sent again automatically. A keyed email's
  told rule (`keyed-email-state.ts`) reads it as it read the `QUEUED` row:
  told.

Both ceiling outcomes alert officers through the exhausted-retry alert's sender
(`email/delivery-failed-alert.ts`), as `admin-email-interrupted`, which says which
of the two it is and what to do (`INTERRUPTED_EMAIL_WORDING`, ALP-1115). It is not
`admin-email-failure`, sent when the retries run out: a club's saved wording for
that one says the email failed and will not be retried, but an `UNCONFIRMED` one
may have arrived. For the same reason a failed Try again on an `UNCONFIRMED` row
raises `admin-email-interrupted` again (ALP-1121). A club's own wording for `admin-email-interrupted` must keep the
title token in its subject and the recipient, template and two sentence tokens in
its body. Neither alert, nor `admin-email-withheld` below, keeps a body or raises
an alert about itself. The review queue marks an `UNCONFIRMED` row "May already
have been delivered"; its **Try again** warns that the member may receive it twice.
Pinned by `delivery-failed-alert.test.ts`, `handover.test.ts`,
`cron-email-retry.test.ts` and `stranded-queued-email.realdb.test.ts`.

A booking email whose "No emails" switch cannot be read is held back: its row goes
to `FAILED` at attempts 1, with the body if one was kept. With a body, the retry job
reads the switch again on a later run: off sends it (after its usual checks), on
retires it as `SKIPPED_NO_EMAILS`, and still unreadable leaves the row for the next
run, with no second alert. Without one, nothing replays the row. Officers get an
`admin-email-withheld` alert that says which applies (`withheldEmailNextStep` in
`email/withheld-next-step.ts`, ALP-1065). It is not `admin-email-failure`, whose
saved wording could tell them the email will not be retried; a club's own wording
for it must keep the two answer tokens:

- body kept: the app tries it again, so do not re-send it. This holds when the
  database refused the row's write too: the row stays `QUEUED` with its body, and
  the sweep above hands it to the retry job;
- no body, but the email's own feature sends a new one on its next run
  (`hosting-coverage-lost`, `pre-arrival-reminder`): do not send one yet;
- a split guest's payment link (`split-guest-payment-link`): the confirm-pending
  job may mint another when the hold next runs out, up to about two days on. It
  mints none while a link is active or once check-in day has ended. If the
  undelivered link could not be revoked, the owed-notice sweep may replace it
  sooner. So send a fresh one from the booking page; it replaces any earlier link,
  and the app then sends none;
- no body otherwise: it will not be retried, so check the booking and send a
  fresh one;
- the row could not be created: the app cannot say, so wait and ask the recipient.

No alert is sent when the row was no longer the sender's (its guarded write matched
nothing): the retry job or the sweep has it, and the sweep alerts officers itself
when no body was kept. A refused write is not that case, and still alerts. The alert
is throttled in memory per booking, template and answer, and capped overall
(`FAIL_CLOSED_ALERT_GLOBAL_MAX`). While the database cannot list the officers
either, or past that cap, only the server log and the email's own row record the
withhold. Pinned by
`booking-no-emails-gate.test.ts` and `withheld-next-step.test.ts`.

Bounce and complaint reports (#5469, owner decisions of 27 and 28 Nov 2026,
`INV-INT-044`). Each mail service's report becomes one neutral event
(`email/delivery-feedback.ts`; SES's adapter is `email/ses-feedback.ts`, and
SMTP2GO's, Mailgun's, Postmark's, SendGrid's and Resend's are in
`email/mail-feedback/` behind one authenticated webhook, #5520 and
`INV-INT-047`), and one rule acts on it. A relay service's deferral, a delay
it is still retrying, is not a bounce and changes nothing; nor is the service
declining to send to an address already on its own suppression list. It records the address's suppression as before: a
complaint or a permanent bounce suppresses at once, a temporary bounce from
the second on, decided by the event's kind (the provider's labels are kept
for display only). A bounce, permanent or temporary, moves to `BOUNCED` only
the `QUEUED`, `SENT` or `FAILED` row the report names. A complaint moves no
row: the email arrived, so it keeps saying `SENT`, and officers get one
`admin-email-complaint` alert per complaint report, for each address it
names, instead (D3, D6), on the
"Reported issues" preference (D4), sent after the suppression is written and
only while it is active. The alert is stored and re-sent by the once-ever
sweep until an officer has it (`sendReplayableAdminAlertOnceEver`,
`INV-INT-042`); only a muted template or nobody on that preference sends
nothing at the start, and a block lifted before the alert goes withdraws it
for good (its claim is kept, so a later block of the address does not bring
it back). The same holds for a copy the email retry job replays, after a
failed send or a hand-over the stranded-email sweep gave back (#5568): each
copy's row names the block it reports (`EmailLog.reportedSuppressionId` and
`reportedBlockLiftCount`), the job asks `complaintAlertStillWanted` before it
claims the row, and a copy whose block was lifted is retired to the
email-failure review queue instead of sent. First send, sweep and replay ask
one rule, `findStandingEmailBlock`: the block is active and has not been
lifted since the alert read it (`EmailSuppression.liftCount`, which each lift
raises by one and a later block of the address keeps), so a new block never
revives an old alert; a new complaint raises its own, and a bounce raises
none. A redelivered report can block the address again after a lift (it is
counted as new when it names no message, or when another report for the
address was recorded in between); that is another block, so it raises its own
alert, whatever became of the first one (the once-only key counts the lifts).
If another complaint had already blocked it again, officers hear of that block
from both. An officer's **Try again** puts the row back to the retry job and
so is asked too. A copy written by the release before #5568 names no block and
is replayed unasked, and an owed alert that release stored carries no lift
count, so a lift undone by a new block goes unnoticed for it and it is sent. A
lift made on the old release during a switchover is not counted: an alert can
go after such a lift and a new block, and a redelivered report that blocks the
address again then shares the first block's claim, so officers may not hear of
the second block. **Stated limit:** a lift that commits between that check and
the send misses the copy being sent, as for a waitlist offer. If the alert can
neither be stored nor sent, the webhook answers with an error and SNS delivers
the report again. A "not spam" report (SES's `not-spam` complaint type, the
recipient moving a club email out of spam) changes nothing: no block, no mark,
no alert (D5). A complaint whose type is missing or not recognised is a complaint,
and the alert says which of the two. Every other
row to the address keeps its status. Nothing more of this site's own email is
sent to a suppressed address because the email core and the retry cron check
the suppression record before every send and write the refused send's row
`BOUNCED`, its body dropped; no other row needs rewriting to stop it.
Invoices that Xero emails at the app's request do not consult the block (D7).
If the retry cron cannot read whether the recipient's own address is blocked,
it skips the row and leaves it for its next run, counted as `skipped` in the
run's result and warned about. If it cannot read the block a complaint alert
reports (`replayStillWanted`), it also leaves the row as found for its next
run, but logs an error only: that row is not counted as `skipped`. The email
core, for a new send, still proceeds
on a failed read (**stated limit**, as before #5469). A repeat of the same
report matches no row (the named one is already `BOUNCED`), is not counted
again toward suppression, and finds the alert's claim kept (`INV-INT-039`).

Which row a report names: the one whose `providerMessageId` matches the id
the service gave the message. Both send paths store that id from the
server's reply to a successful send (`email/provider-message-id.ts`, one entry
per recognised service; SES, recognised from `USE_AWS_SES`, whose reply is
`250 Ok <id>`), only in SES's documented shape (hex groups joined by hyphens,
at most 128 characters, lower-cased); any other reply stores nothing. A relay
service `EMAIL_RELAY_SERVICE` declares (#5520) is read the same way: SMTP2GO's
`250 OK id=<id>` and SendGrid's `250 Ok: queued as <id>`, kept in their letter
case; Mailgun and Resend name no id, so their emails are found by Message-ID;
and each Postmark send carries an id the app makes, as Postmark metadata,
which the row stores and Postmark's reports return. When no
row has the report's id, the row whose `messageId` the report carries is
matched instead, whatever id it stored (a Message-ID names one message): the
Message-ID header the mail library generated, which SES replaces on the way out and
reports only among the original headers, sent only when the identity is set
to include them (`CONFIGURATION.md`, "SES Bounce and Complaint Feedback").
The two provider facts this rests on are read from AWS's documentation, not
tested against SES: that the SMTP reply's id is the `mail.messageId` a
notification carries (were it not, no stored id would match and only the
header fallback would find an email; a header match on a row whose stored
id differs from the report's is logged as a warning, so that shows up), and that a notification's
`commonHeaders.messageId` is the original header (`mail.headers`, also read,
is documented to be).

**Stated limits:**
- A row with no stored id (sent before #5469, by the previous release,
  through an SMTP relay or other server the app does not recognise, or in
  development mode) is matched only through those headers; without them no
  row is marked, the address is still suppressed, and an email that did bounce
  keeps reading as `SENT`.
- When the `SENT` write fails after the server accepted the email, or misses
  because the stranded-email sweep settled the row first (#5298), neither id
  is stored. The row stays `QUEUED` until that sweep flags it `UNCONFIRMED`
  at the retry ceiling, a later bounce cannot match it, and the "was the
  member told" rule reads it as sent.
- After a single temporary bounce the address is not yet blocked, so its
  pending `FAILED` rows are retried until a second temporary bounce blocks
  it; each row gets at most one more accepted send before that.
- Rows marked `BOUNCED` by the old rule, which marked every row to the
  address, stay as they were (no data rewrite).
- During a blue-green switchover the previous release, still handling some
  reports, neither stores nor reads the id, marks every row to the address
  (complaints and "not spam" reports included), and sends no complaint alert.
- A crash between the suppression write and the alert's store, when SNS's
  redeliveries end before the webhook's processing lease expires, loses the
  alert; the block itself stands.

Bounces read from the club's bounce mailbox (#5517, `INV-INT-048`). A club on
any other mail server names, on Admin → Help & system → Email Deliverability, the
mailbox its server sends "delivery failed" messages to. The `bounce-mailbox`
job reads it every 30 minutes, on the club's declared live site only
(`INV-INT-057`: a copy is SKIPPED, an unconfirmed site's run fails, and neither
connects), and the mailbox adapter (`email/mailbox-bounce-feedback.ts`) turns each standard delivery status
notification into the same neutral bounce event, for one row only: a `QUEUED`,
`SENT` or `FAILED` row created within 30 days whose `messageId` the report
returns and whose `to` is the report's failed recipient. That row moves to
`BOUNCED` by the rule above, and its address's suppression is recorded by the
same threshold (`5.x.x` permanent, `4.x.x` temporary). A delay warning, a
report returning no Message-ID, one naming an id the app never issued or
another address, and any other mail change nothing. A report read again finds
its row already `BOUNCED` and changes nothing. The job lists only mail that
arrived within the same 30 days. **Stated limits:** a bounce that is not a
standard report (plain text only) is not read, nor is one whose
human-readable part runs past the first 256 KiB the job reads. For a
mailbox bounce the rule marks the row and writes the suppression in one
transaction, the suppression only when its own mark moved the row: a run that
dies part-way leaves neither and the next read does both, and of two runs
reading one report at once only the one whose mark landed counts it.

A Google Workspace or Gmail, or Microsoft 365 or Outlook, mailbox (#5518,
`INV-INT-052`) is read the same way, by the same job, after one extra step: a
sign-in through the club's own app. How the mailbox signs in (the settings
row's `signIn`, or no row):

```text
no mailbox -> (password save) PASSWORD
no mailbox, PASSWORD, GOOGLE or MICROSOFT -> (finished sign-in) GOOGLE or MICROSOFT, either provider
GOOGLE or MICROSOFT -> (password save, password required) PASSWORD
PASSWORD -> (password save) PASSWORD
any -> (turn-off) no mailbox
```

A step out of `GOOGLE`, or to another Google account, asks Google to cancel the
earlier access once the change has committed. The answer never undoes the
change; it is only audited and shown. The same Google account signing in again
asks nothing, and neither does a site not declared as the club's live one
(`INV-INT-056`).

Starting a sign-in changes none of these: it stores a pending sign-in beside
whatever is read now, which keeps working until the finish. The pending
sign-in has its own short life:

```text
(start) pending -> (callback: state and admin match, unexpired) exchanging -> (claimed) finished sign-in
pending or exchanging -> (expired, cancelled, provider refused or unreachable, at its callback) removed
pending or exchanging -> (newer start) replaced; (password save, turn-off, or the card's cancel with no mailbox, a turn-off) removed
pending -> (callback whose state or admin does not match) unchanged
exchanging -> (a second callback for it) unchanged; that callback asks the provider nothing
```

It expires when the recent-auth proof it was started with does, at most five
minutes after the start. A callback that finds it gone or replaced changes
nothing. Each run first turns the refresh token into an access token; revoked
or expired access records `SIGN_IN_FAILED`, and the card asks for a new
sign-in. A refresh token Microsoft replaced that cannot be stored, because an
admin's sign-in or turn-off moved it, stops the run with nothing read.

In the mailbox itself the job changes one thing (owner decisions, 29 Nov
2026): each bounce report it has handled, whether or not it named an email the
app sent, is marked as read (`\Seen`), after its database work and before the
read position moves past it. Every fetch is a peek, so no other message is
flagged. Mail that is not a bounce report is counted, and only the count is
stored (`BounceMailboxSettings.nonBounceMessagesSeen`), written with the read
position so a message is counted once; it starts again when the mailbox or the
folder's UIDVALIDITY changes. A server that refuses the flag does not fail the
run: the bounce still counts and the run logs how many reports it could not
mark.

```text
email queued -> send attempted -> sent
queued, never handed over, stranded past the threshold -> failed (retried) or failed at the ceiling (no body)
queued, hand-over started or unknown, stranded past the threshold -> failed at the ceiling, unconfirmed (officer decides)
sent -> bounce naming this message -> bounced; address suppression recorded
sent -> complaint naming this message -> stays sent; address suppressed; officers alerted once per report and address
sent -> not-spam report -> nothing changes
confirmed copy -> environment-safety suppression (terminal, no provider contacted)
unconfirmed role or capture-in-production -> retryable failure carrying a block reason
send failure -> retryable failed -> suppression + booking authority rechecked
current authority + current mailbox -> delivery HTML re-finalized -> guarded claim -> retried by cron
revoked authority or stale mailbox -> detail CTA removed, bearer/page action preserved -> retried
unknown legacy authority -> retired for manual review
application rollback -> old worker cannot select quarantined new-version booking body
exhausted or suppressed -> admin-visible failure/suppression
exhausted + body retained -> operator requeue (Try again) -> retryable failed
```

An exhausted failure of `booking-confirmed`, `pre-arrival-reminder` or
`split-guest-payment-link` is never replayed, so the queue offers no **Try
again** for it. An officer with bookings edit access sends a fresh copy from the
booking page instead (ALP-588), which the failure's row links to: rendered again from
the booking's current owner and data through its normal sender and `sendEmail`,
with the payment link re-issued by the existing revoke-and-remint workflow. Only
an outcome of `sent` archives that booking's earlier exhausted failures of the
same email (an `email.failure.reviewed` audit row each) and writes
`booking.email.freshCopySent`; the old `FAILED` rows stay as history. A
pre-arrival copy sent inside the daily window also stamps
`preArrivalReminderSentAt`, so the cron does not send a second.

```text
exhausted sensitive booking email -> fresh copy sent -> earlier failures archived + audit row
exhausted sensitive booking email -> fresh copy withheld or failed -> nothing archived, nothing recorded
```

The organiser's extra-invoice notice (#4299) starts as a durable `FAILED` row
with a pending-delivery reason, retained retry HTML, and an id derived from the
template and booking change. Only the retry worker sends it, after its normal
15-minute backoff and recipient checks. Replaying invoice creation finds the
same email row; failure to persist that row leaves the invoice operation
retryable. This avoids a synchronous send racing email recovery.

A notice a committed change owes is recorded before any row exists (#5433,
`src/lib/owed-notice/`). The change's transaction writes one `OwedNotice`
marker per notice, with a deterministic id (kind, subject, event time and an
optional variant), stamped with the event time. After the commit each marker
is claimed by a stamp-guarded update, its notice sent at once, and the marker
cleared when the notice is settled. A send that throws, or a job that stops
first, leaves the marker. An officers' alert that reached nobody because
every failed copy has no `EmailLog` row (it failed before the row was
written, or its row write failed) leaves it too, held for the kind's longer
retry, so a lasting fault does not write an undeliverable-alert escalation on
every run. A copy that failed after its row was written is the retry cron's,
and no officer to tell is final. The sweep (`drainOwedNotices`) runs from the
confirm-pending job and from this job, every 30 minutes. For each kind this
release knows, it claims each marker whose stamp, the event or its last
attempt, is at least the kind's wait old, and then:

- clears it with an error log, sending nothing, when it cannot be read;
- clears it without sending when its subject is gone or has moved on (the
  kind's `stillOwed` reads current state);
- past the kind's cut-off, or past its maximum age, runs the kind's own step
  instead (for a member's notice, an alert to officers), so the age check can
  never skip that step; a kind with no such step is cleared with an error log,
  and past its maximum age it is cleared without its subject being read. The
  step runs at least once, not exactly once (a stop before the clear runs it
  again), so a kind whose step must happen once sends it through
  `alertOfficersOncePastCutoff`, a once-ever claim keyed on the marker;
- clears any marker past twice its kind's maximum age with an error log,
  unread, whatever the kind, so a step that keeps failing cannot keep it;
- otherwise sends it again, as right after the commit.

A kind the running release has no deliverer for is never read, so a marker a
newer release wrote during a blue-green switchover stays for that release.
The sweep reports markers of such kinds that are over a week old, at most
once a day (an error log naming the kinds and how many, counting to 100), so
a kind nobody delivers is seen. It keeps reporting until the rows are gone:
rolling forward to the release that knows the kind delivers them, or an
operator removes a kind that has been abandoned (`docs/UPGRADING.md`,
"Owed notices get their own table"). A marker can be written only with a kind
this release delivers (`OWED_NOTICE_KINDS`).
Each job caps its sweep: the email retry job 100 markers or two minutes a
run, the confirm-pending job, which sweeps before its pending-booking pass,
25 or 30 seconds. A capped run takes the kinds' lists in turn, so no kind
starves another, and a marker another run holds does not count. The rest stay
owed for the next run. The email retry job replays failed rows whatever the
sweep does, and a failed run's record still carries the sweep's counts.

A member's notice carries an event key, which becomes its `EmailLog` id, so
however often it is sent it has one row, and a provider failure leaves that
row `FAILED` for the retry cron. An officers' alert has one row per officer
and no such id, so it can arrive twice: after a crash between its send and
the clear, or when a send is still running a kind's whole wait after its
claim (or two app instances' clocks differ by about that much) and a sweep
claims the marker again. The member is still sent one email in both cases.

**Stated limit, for every keyed notice.** A crash during the provider call
itself leaves the member's row `QUEUED`, and the sweep's own send finds the
row recorded and sends nothing. Since #5298 the stranded-email sweep
(`INV-INT-043`) flags such a row to officers rather than send it again: for
money-related notices a duplicate is worse than a missed email. A crash before
the hand-over is sent again once. The same holds for every inline send with an
event key.

The confirm-pending cron's bump notices (#5407) are the first kinds on this
mechanism: one marker for the member's email (`booking-bumped` or
`booking-guests-cancelled`) and one for the officers' `admin-booking-bumped`
alert. Their wait is an hour (a day after an attempt that reached nobody),
their maximum age and cut-off seven days with no officer alert past it, and
the member's event key is `<bookingId>:<bumpedAtMs>`, as #5407 shipped. Since
the sweep also runs in the 30-minute email retry job, a bump send that failed
before its email row was written is retried about every hour to hour and a
half, where it was every three hours (the confirm-pending job's cadence). A
provider failure after the row was written is still the failed-email retry's
to replay, as before. The
sweep clears a bump notice without sending when the booking is gone, is no
longer cancelled, or has a `CANCELLED`, `MEMBER_PAID` or
`NON_MEMBER_CONFIRMED` booking event after the bump (it was reinstated and
moved on; the bump itself writes only `BUMPED`). A settlement marker, a
`CANCELLED` event that cancels nothing, does not count
(`NOT_A_SETTLEMENT_MARKER_WHERE`). Most cancel and confirmation events are
narrative, written best effort after their own commits; a few decision
records commit with what they describe. A lost narrative event still leaves
the booking told it was bumped, so this narrows the reinstated case rather
than closing it. A release before #5433 wrote the bump markers to
`AlertCooldown`; the sweep still drains those, with the same claim and event
key, so a bump is sent one member email whichever table holds its marker
(`booking-bump-notice-owed.ts`).

The waitlist (#5433, `INV-CAP-043`) adds four kinds: the member's
`waitlist-offer` email and the officers' `admin-waitlist-offer` alert, recorded
by the offer pass, and, recorded by `expireStaleOffers` for each lapse in one
insert, the member's `waitlist-offer-expired` email or, for an offer the member
was never told about, the officers' `waitlist-offer-lapsed-untold` alert
(owner decision D5; the offer's time in its payload). Their wait is 30 minutes (a day after an
officers' attempt that reached nobody). The offer email's event key is
`<bookingId>:<offeredAtMs>`, the offer-expired email's `<bookingId>:<expiredAtMs>`.
They are cleared without sending when the booking is gone or has moved on:
no longer `WAITLIST_OFFERED`, or a different offer, for the offer; no longer
`WAITLISTED`, or the stay ended, for the lapse's two. The offer email's cut-off
is the later of the start of the check-in date in the club's time zone and the
offer's own deadline, the
offer-expired email's seven days; past it officers are alerted once with
`admin-waitlist-notice-unsent` (`alertOfficersOncePastCutoff`), unless the
offer email was told after all. The officers' offer alert, which says whether the
offer email was sent, withheld or not delivered and states the deadline in
force, waits only while that is unknown (the email is the retry cron's, or
never sent and still owed), then goes, as it did before #5433, unless the offer
has moved on meanwhile or seven days have passed; when the email did not reach
the member the officers also get the "not sent" alert; it and the
lapsed-untold alert last seven days, with no alert past it. The lapsed-untold
alert shares the offer email's once-ever claim, so one offer alerts the
officers once, bar the stamp limit above. The sweep's offer email restarts the offer window
before it sends (Waitlist Lifecycle).

**Stated limit: a failed offer email is replayed with the deadline it was
rendered with.** A provider failure after the offer email's row was written is
the retry cron's to replay, and the restart applies only to an email that
never reached its row. The deadline this can cost the member is small when
the replay succeeds: the retry cron makes at most `EMAIL_RETRY_MAX_ATTEMPTS`
attempts, `EMAIL_RETRY_BACKOFF_MS` apart (`src/lib/email/retry-selection.ts`).
It does not always succeed: a row that exhausts those attempts, or bounces,
was never told. The sweep then alerts the officers once instead of clearing
the notice silently, and a lapse of that offer counts as never told. A replay
still pending when the offer ends is retired, not sent, unless the retry job
had already claimed it (Waitlist Lifecycle).

A lodge whose rules stop an offer adds one more (ALP-1447, `INV-CAP-047`,
`waitlist-refusal-notices.ts`): the member's `waitlist-offer-blocked`, recorded by
the offer pass or a refused accept's return beside a new `WaitlistRefusalReceipt`.
Its event key is `<bookingId>:<receiptId>`, so one receipt has one email.

```text
no receipt -> skipped for a rule, or put back by a refused accept -> receipt + notice owed
receipt exists -> skipped or put back again -> nothing
notice owed -> still WAITLISTED, rule still refuses there -> sent, cleared
notice owed -> moved on, lodge closed or dropped, reason cleared -> cleared with its receipt, unsent
notice owed -> the unpaid-subscription setting or the age tiers cannot be read -> kept
notice owed -> seven days old -> cleared with an error log, officers not alerted
email FAILED -> retry job: same question, and the copy still says what is true -> replayed
email FAILED -> retry job: no longer true -> retired with its receipt (kept if an earlier copy may have arrived)
email FAILED -> retry job: every try used, or a blocked address -> receipt kept, never told again
email withheld by "No emails" -> next refusal once it is off -> receipt replaced, notice owed
```

A receipt that goes lets the next pass that skips the member tell them once.

One pass sends up to `WAITLIST_REFUSAL_NOTICES_SENT_AT_ONCE` itself and leaves the
rest to the sweep, which takes at most 50 of a kind in a run, because the waitlist job waits for
its passes.

A card payment's confirmation (#5433 PR 3, owner decisions D1, D7 and D8) is
the kind `booking-confirmed`. Every card door that confirms a booking by itself
asks the settle to record it (`owesPaidConfirmation`): the Stripe webhook, the
confirm-payment route and the confirm-pending job's saved-card charge (PR 3),
and the create-payment-intent and payment-link recoveries of a capture whose
webhook was missed and the charge-saved-method route, whether an officer or an
authorised cron call starts it (the card recovery doors; owner decision D12,
28 Nov 2026, for the charge-saved-method route). Before that change those three
sent no confirmation, and the webhook arriving after their settle found the
booking already paid and sent none either.
`settleAndPostBookingReceipts` writes the marker last in its transaction when
the settle body returns a fresh `paid`, so a replayed settle that finds the
booking already paid writes none. A booking id that cannot key a marker is an
error log, never a throw: the payment settles, no confirmation is recorded, and
the settle hands back `paidConfirmation: null`, so the door sends it once,
unkeyed (unreachable with today's ids). For the three PR 3 doors that is what
they sent before #5433; for the three card recovery doors it is new, as they
sent nothing before. A caller that did not ask gets no `paidConfirmation` at
all, and the after-commit sequence then logs an error and sends nothing, so a
door that forgets the flag never sends a confirmation the sweep cannot see. An
officer's confirm-pending-guests charge asks for it unless the officer's own
"do not notify" governs the charge it settles (#5470,
`officerWithholdsConfirmation`). The choice is stamped on the saved-card charge
attempt before the card is charged (`PaymentTransaction.paidConfirmationWithheld`),
and the settle reads it from the row of the intent it settles: on "do not
notify" it records nothing and hands back `paidConfirmation: "withheld"`, so
the member is sent nothing whether the route or the Stripe webhook settled
first. With "notify" on, the member is sent one confirmation, by whichever
settled; before #5470 a webhook that settled first sent its own, ignoring the
officer's choice, and the route then sent a second. A later run that settles
the same attempt while the claim stands (the Stripe webhook finishing a
promotion the route could not) reads the same choice. The choice holds for the
charge the officer started whatever happens to their claim: Stripe answering
`processing`, a timed-out call that did charge the card, or a stopped request
the confirm-pending job's recovery hands back each releases the claim, and a
later capture of that charge, by the webhook or a replay of the same attempt,
still sends nothing. "Do not notify" governs only a charge the click started:
the fresh attempt it created, settled with its own intent. On any other charge
the route asks for the confirmation and that charge's own row decides, as it
does for the webhook, so the outcome is the same whichever settles first. That
covers a click that replays an earlier charge (another officer's or the job's
attempt, the member's own `/pay` or link intent on the same card, or an attempt
already handed to the member), which never stamps it; and a click whose claim
ended an earlier attempt (the card was replaced) and whose charge step then
settles with that attempt's still-processing or captured intent instead of
charging the new card, removing the click's own attempt row
(`keepExistingRow`): that earlier attempt's own choice stands. The choice is
not copied onto it because the app cannot tell whether the member completed
that earlier charge themselves (for example by approving it with their bank
after the pay door handed it to them), which the decision says earns them a
confirmation. So an officer who first charged with "notify" and re-clicks
"without emailing" on the same charge does not stop the member's
confirmation. One exception keeps the officer's choice: a replay of an attempt
that had no intent yet (its first call timed out), when the pre-record of
Stripe's answer fails, leaves the settle a new row without the flag, so the
route asks only if the officer chose to notify. That is the one order-dependent
case left, and it needs a database failure between Stripe's answer and the
settle: if the replayed attempt did not carry "do not notify", the member is
confirmed only when the webhook settles first. The choice is cleared in two
ways. When the payment passes to the member (`handPaidConfirmationToMember`):
the attempt's answer recorded as needing the member (`requires_action`,
`requires_payment_method`, `requires_confirmation`), in the transaction that
records it; or the member's own pay door (their payment link, or `/pay`)
handing them that intent, a write on its own. The member's payment is then
confirmed as usual (lane decision on #5470, 2 Dec 2026). And when a later
officer clicks with "notify" on (`recordPaidConfirmationChoice`): the clear
reaches the click's own attempt and every earlier attempt its claim ended,
before Stripe is called, so it holds whichever of them ends up settled; a later
"do not notify" never overrides an earlier "notify". After "do not notify" the
route's success response says whether the choice held (`notifyChoiceHeld`,
from its own settle or from the row the winning settle read), the audit
records the suppression only when it held, and the officer's message says when
the member still gets their usual confirmation. After its commit each door runs the one
sequence `queueInvoiceAndDeliverPaidConfirmation`, as does the confirm-pending
job's zero-balance confirmation (below): it queues the booking's Xero invoice
first and then delivers the marker (the invoice queue is one outbox row, then
an inline outbox kick when Xero is connected; no job re-queues a missed one, so
it goes first). A door whose settle found the booking already paid, or a
recovery that settled nothing because the payment was already recorded, sends
nothing: the settle that marked the booking paid owns its confirmation. The
wait is 30 minutes (a day after an officers' attempt that reached
nobody), the event key `<bookingId>:<paidAtMs>`. The email is rendered from the
booking as it stands then (`paid-booking-confirmation-email.ts`), stating any
upward change since the payment that is not yet collected. It is cleared
without sending when the booking is gone, deleted, or no longer `PAID` or
`COMPLETED`: cancelled, with or without a refund, or its payment reversed. A
partial refund that leaves it paid does not stop it. The sweep checks this,
and every send reads the booking's status again, by primary key, just before
it goes. The cut-off is the end of the check-in day in the club's time zone, or
seven days after the payment if that comes first (D7). It is the sweep's only:
the attempt right after the payment always sends, even for a payment recorded
after the check-in day, as before #5433. Past it officers are alerted once with
`admin-booking-confirmation-unsent`, unless the email did reach the owner after
all. Every send is followed by a read of the email's row by the told rule the
waitlist offer shares (`email/keyed-email-state.ts`): told (sent, or withheld
by "No emails" or a non-production copy), cleared; held back by the
installation's environment gate, cleared, because the gate already writes that
row to the retry ceiling, where it waits in the email-failure review queue, as
before #5433; otherwise (a provider failure, a bounce or suppressed address,
a "No emails" switch that could not be read, or no address at all, a walk-in's
placeholder or an organisation with none, D8) the officers get the alert, once
per payment, through the notice's own durable claim. For an unreadable "No
emails" switch the email core also sends its own `admin-email-withheld` alert,
to support-area editors rather than the booking-review officers, so officers
can get both. That is accepted: the core's alert is not durable (it is
throttled in memory, a failure to send it is only logged, and it is never
retried), and the issue already accepts that officers may very rarely get an
alert twice rather than a paid booking go unflagged. The confirmation's body is never kept, so the retry cron never
replays one, and a booking cancelled after a failed send is not sent it later;
it needs no "still wanted" check.

The seven-day limit (D7) applies when every attempt has failed to send for a
week after the payment while the check-in day is still further away: the sweep
then stops, clears the marker and alerts officers once, as at the cut-off.

The confirm-pending job's saved-card confirmation now goes through the same
renderer as the webhook's: a split parent with a provisional child gets the
paragraph about the separately charged guests, and an upward change still to
pay shows as "Still Owing". The job no longer sends a second confirmation when
the webhook settled the same charge first: before #5433 it sent on "already
paid" too.

**Stated limits for the confirmation.**

- It can arrive hours late (D1): a recovered one goes on a sweep at least 30
  minutes after the payment, and the email retry job sweeps every 30 minutes.
- A cancel that commits between the status read just before a send and the
  provider call is still sent the confirmation.
- If the email's row was inserted but the app saw an error, the send is not
  made and the marker stays; the sweep then finds the row `QUEUED` and counts
  the owner as told, sending nothing. Before #5433 that confirmation was sent
  anyway, its row left queued.
- In the webhook and the confirm-payment route the member's email now waits
  for the Xero invoice to be queued, which runs one pending outbox job inline
  when Xero is connected (the oldest, not necessarily this booking's, and it
  can make several Xero calls). The handler takes no longer in all than before,
  but a stop during that call now loses the immediate send; the marker
  recovers it on a sweep about half an hour later.
- A booking edited downward after the payment is confirmed at its new worth,
  as an officer's fresh copy is.
- During a blue-green switch the previous release settles with no marker and
  sends inline as before, and its confirm-pending job still sends its own
  unkeyed copy on "already paid", so an owner can get two confirmations if that
  job runs after this release's webhook sent the keyed one. A marker this
  release wrote is swept only by a release that knows the kind, so after a
  rollback it waits for this release to return: a rollback that outlasts the
  seven days or the check-in day ends in the officers' alert when this release
  returns, and past fourteen days the marker is cleared with only an error log.

The rest of the confirm-pending job (#5433 PR 4) adds seven kinds, and puts the
zero-balance confirmation on PR 3's `booking-confirmed` kind. Each marker is the
last write of the transaction that commits its change, and is first asked
whether it can be keyed (`recordOwedNoticesIfKeyable`). One that cannot is an
error log and nothing recorded: the change commits and its notices are sent
once, unkeyed, as before #5433 (unreachable with today's ids). A lost claim
returns before any marker is written. Owner decisions D9, D10 and D11 (27 Nov
2026) govern who is alerted and when these notices stop.

- **Zero-balance confirmation (CP-1).** The `PENDING -> PAID` claim at a zero
  worth records `booking-confirmed`, keyed `<bookingId>:<paidAtMs>`, and the job
  delivers it after the `NON_MEMBER_CONFIRMED` event and the Xero invoice queue,
  where it sent before. D1 and D7 apply as for a card payment, and D11: an owner
  who cannot be emailed at all raises the officers' alert, as D8 does for a card.
  The job's own confirmation renderer is gone: the email is the shared one, so
  a split parent with a provisional child gets the paragraph about the
  separately charged guests.
- **A request hold ending in cancellation (CP-4)** records
  `request-hold-cancelled-member` (the requester's
  `booking-request-payment-expired`) and `request-hold-cancelled-officers`
  (`admin-booking-request-hold-cancelled`); **a split guest portion cancelled at
  the end of the check-in day (CP-5)** records `split-guest-cancelled-member`
  (`split-guest-portion-cancelled`) and `split-guest-cancelled-officers`
  (`admin-split-settlement-cancelled`), each with `parentUnpaid` (1 or 0) in its
  payload, which both wordings read; a payload that cannot be read is worded as
  unsettled. The member's event key is `<bookingId>:<cancelledAtMs>`. Cleared
  without sending when the booking is gone, deleted or no longer `CANCELLED`.
  D10: the member's notice stops at the end of the check-out day in the club's
  time zone, or seven days after the cancel, whichever comes first; the
  officers' after seven days, with no alert past it. Delivered member first,
  then officers, before the waitlist wake, as before.
- **A split guest portion's payment link (CP-6)** records
  `split-guest-payment-link`, keyed by the link's id with the booking in its
  payload; the raw token is never stored. The email is sent keyed by the link
  (`email:split-guest-payment-link:<linkId>`). The first attempt decides from
  what the send returned, as before #5433, not from the row: an email not
  delivered has its link revoked by id, which clears the marker, because the
  job's next extension re-mints and sends. The marker stays when that revoke
  fails, or when the send threw before its keyed row was written (a failed row
  insert throws once the send is keyed). Such a link is left live, not
  revoked, so the job's next extension finds it active and mints no other; the
  sweep re-issues it. The sweep clears the marker without sending when the
  booking is gone, deleted or not `PENDING`, the link was used or is gone, or a
  newer link was minted for the booking. Otherwise it reads the original
  link's row by the told rule: told or in flight, cleared. Not told, it
  re-issues through the booking page's own path
  (`prepareSplitGuestPaymentLinkReissue`), which revokes the link, mints a new
  one and records the new link's email as owed in that same transaction, then
  delivers the new link as the job delivers its own. A re-issue answered "No
  emails" mints nothing, so the original link is revoked by id, as the first
  attempt does, and the job's next extension mints and sends once the switch is
  off again. A chain of re-issues is one notice: each new link's marker carries
  the chain's first mint (`originAt`) and its re-issue count (`recoveries`).
  Re-issues are spaced from the previous mint by a schedule that grows with the
  count (`linkReissueSpacingMs`): the first at the sweep's usual 30 minutes,
  the next 6 hours after the previous mint, the next 24 hours after it, and
  each later one 48 hours after it, the job's own extension cadence. There is
  no fixed count; a marker whose next re-issue is not due yet is held, not
  cleared. A fault that keeps every send throwing before its row mints six
  links in the seven days (five re-issues), and a fault that clears is retried
  at the next due re-issue. A failure that does not throw (a suppressed
  address, the environment's send gate) is not kept: its link is revoked, the
  marker clears with no alert, and the job's next two-day extension mints and
  sends again, as before #5433. A row that cannot be read after a send threw
  counts as "do not know": the link stays live and owed, and the sweep reads
  the row again before any re-issue, so it never revokes a link whose email is
  sent or queued; a read that fails there too holds the marker for a later
  sweep. So every link the job's extension or this recovery mints, while live
  and never emailed, has a marker until it is told, used, revoked or past its
  cut-off. A link the booking page's button or an officer's fresh copy mints
  is not owed: as before #5433, a stop after its commit and before its email
  leaves it live and unsent, and that person sees the outcome and can send
  again. D10: the cut-off is the link's own expiry (the end of the check-in
  day), or seven days after the chain's first mint, whichever comes first;
  past it, unless the email reached the member after all, the chain's current
  link is revoked by id and officers are alerted once. A revoke that fails
  keeps the marker, and the next sweep revokes again before the alert.
- **A retired saved card** (`retireAndEscalateUnusableSavedCard`): the two
  clears now run in one transaction, with no advisory lock as before, whose
  last write records `saved-card-unusable-member` (`saved-card-charge-failed`,
  keyed `<bookingId>:<retiredAtMs>`) and `saved-card-unusable-officers` (the
  `admin-payment-failure` alert, whose facts travel in the payload: the reason,
  whether the claim was handed back, the amount, and the provider's id-shaped
  codes). Stripe's own message is free text, which a payload never holds, so
  only the alert right after the clear quotes it; a recovered alert says it was
  not kept. A recovered alert words whether the booking is pending from the
  booking's status when it is sent, not from the payload, so it cannot say the
  booking is stuck after an officer has put it right. Cleared when the booking
  is gone, deleted, or neither `PENDING` nor `CONFIRMED` (`CONFIRMED` is the
  state a failed hand-back of the claim leaves), and for the member's email also
  when a card the job can charge has been saved since. D10: the member's email
  stops at the end of the check-in day, or seven days, whichever comes first;
  the officers' after seven days. Before #5433 a stop between the clear and the
  sends lost both for good: with the card cleared, the next run takes the
  missing-payment-method path, which only logs.

A payment that arrives for a booking holding no beds, on a lodge that has since
filled, adds two kinds (ALP-1376, `INV-PAY-193`,
`lodge-full-cancellation-notices.ts`): `lodge-full-cancelled-member` (the
member's `booking-lodge-full-cancelled`) and `lodge-full-cancelled-officers`
(`admin-lodge-full-booking-cancelled`). The transaction that cancels records
both as its last write: the card settle every card door shares, or the inbound
Xero settle for a bank transfer. A door that lands later finds the booking
`CANCELLED` and records none. The payload is where the money goes
(`card_pending`, `credit`, `manual` or `club_to_check`) and three figures in
cents: what goes back, the part of it to check, and account credit restored; one
that cannot be read names no figure. The member's event key is
`<bookingId>:<cancelledAtMs>`. Cleared when the booking is gone, deleted or no
longer `CANCELLED`; the waits and cut-offs are the hold-ended cancellations'. A
card door delivers after its refund attempt, whichever way that went, and after
the alert that the attempt failed, which no sweep would recover. As each
notice is sent it reads the card refund's row (`readCancelledCardRefund`): on its
way while Stripe has it or the retry job still owes it; paid back another way, or
checked and closed, where an officer has closed it so since; otherwise to check.
It also reads whose place was cancelled: the guests' half of a split booking
(`isSameOwnerSplitHalf`, never a group joiner) leaves the member's own half, and
the wording says that half is confirmed, or unchanged, only while it stands. Before
the email retry job replays a failed copy of the member's email, it compares what
the copy says of the refund and of their place with what would be said now, and
retires one that differs (`email/retry-still-wanted.ts`); the next sweep then
alerts the officers. The officers' own failed copy is replayed as written: their
marker clears once the retry job holds that copy, so retiring it could leave them
told nothing.

A free booking not yet confirmed that is cancelled because the lodge is full, by the hold job
or as someone leaves or joins it (ALP-1442), adds two (ALP-1431, `INV-MOD-065`, `free-hold-full-notices.ts`): `free-hold-full-member`
(`booking-free-hold-lodge-full`) and `free-hold-full-officers` (`admin-booking-bumped`
with its own reason). The cancel records both as its last write. The member's marker, here
and for a bump, carries the account credit given back, which `booking-bumped`,
`booking-guests-cancelled` and `booking-free-hold-lodge-full` name. They are cleared, wait
and expire as the bump's do (`BUMP_KIND_COMMON`). They are kinds of their own because the
release before, sweeping during a deploy, would send an unknown variant of the bump's as
the "non-member booking" email; a kind it does not know it leaves.

An unconfirmed booking that starts to wait for an officer (`INV-HOST-058`) adds one
(ALP-1385, `booking-review-waiting-notice.ts`): `booking-review-waiting-officers`
(`admin-booking-review-waiting`, on the "Booking review required" preference). The
hold job's resolver, or the confirm-draft route when a member sends the booking in,
records it as its last write; since ALP-1405 so do a group join that waits and a joiner's
payment link that opened a review (`INV-HOST-060`), and since ALP-1431 a hold with
nothing to pay that an edit or the job stopped (`free-hold`), and since ALP-1442 one with
nothing to pay, no room and an invoice or payment already (`free-no-room`) or a group others have joined (`free-hosts-group`). One whose
approval cannot book it, because its money is not the member's own to settle, says so (`free-then-edit`). The payload says which, for the wording. Cleared when the
booking is gone or deleted, is no longer `DRAFT`, `PENDING`, `PAYMENT_PENDING` or `AWAITING_REVIEW` (the
email says nothing was charged; a paid one still waits in Approvals), or its review is no
longer `PENDING`; seven days at most.

After a send, the member kinds other than the payment link's first attempt
read their email's row by the told rule, through one helper the paid
confirmation shares (`owed-notice/member-email.ts`): told (sent, or withheld by
"No emails" or a non-production copy), or held back by the environment gate,
cleared; held by the retry cron, kept for it; anything else (a failure nothing
replays, a bounce or suppressed address, a "No emails" switch that could not be
read, no address at all: D9), officers are alerted once with **Booking email
not sent** (`admin-booking-notice-unsent`). The same alert goes past a cut-off,
unless the email reached the member after all; a row the retry cron still holds
past a cut-off keeps the marker rather than alerting, until the cron gives up
or the hard ceiling clears it. The payment link alerts only past its cut-off.
The wait for every kind here is 30 minutes (a day after an officers' attempt
that reached nobody); the officer kinds share one answer to `sendToAdmins`'
result (`owed-notice/officer-alert.ts`) with the bump and waitlist alerts. The
recurring officer reminders (an extended request hold, an unpaid split guest
portion) are not owed: the next due reminder goes out anyway.

**Stated limits for PR 4's kinds.**

- A booking reinstated and cancelled again between a cancel and its sweep still
  counts as cancelled, and is sent the notice.
- A recovered payment link mints a new link, so the member can hold more than
  one link email in all, each earlier one never delivered (at most six links
  in one chain's seven days, on the spacing above). A failure that does not
  throw is re-sent at each two-day extension until the booking ends, as before
  #5433, with no officers' alert.
- **Booking email not sent** can reach officers moments before the routine
  notice about the same booking (the officers' copy of the cancellation, say),
  because the member's notice is delivered first, as before #5433. Its note
  names the email it is about, so it stands alone.
- The officers' saved-card alert now says the owner's email is sent
  separately, not that it has been sent, since the alert can go first.
- The saved card's two clears now share a transaction. Under connection-pool
  pressure that transaction can fail to start where two separate statements
  would not; the card is then detached at Stripe but still on the rows, and the
  next run's charge is refused and lands in the same branch, which relies on
  the classifier recognising Stripe's refusal again.
- During a blue-green switch the previous release commits these changes with
  no marker and sends inline as before. A marker this release wrote is swept
  only by a release that knows the kind, so after a rollback it waits for this
  release to return, and past twice its maximum age it is cleared with only an
  error log. The previous release (PR 3) also delivers `booking-confirmed`
  markers, so it can send a zero-balance confirmation this release recorded,
  and its "Booking confirmation not sent" alert carries the older note, which
  says the booking "was paid".

```text
change commits + markers -> claim -> send settled -> marker cleared
change commits + markers -> claim -> send throws -> marker kept -> later sweep (a wait on) claims -> send -> cleared
change commits + markers -> claim -> officers' copies all lack a row -> marker held (a day for the bump) -> later sweep claims -> send -> cleared
change commits + markers -> job stops -> later sweep claims -> subject still owes it -> send -> cleared
later sweep claims -> subject gone or moved on -> cleared, nothing sent
later sweep claims -> past its maximum age, kind with no past-cut-off step -> cleared, nothing sent
later sweep claims -> past the kind's cut-off or maximum age -> kind's own step (or cleared, error log)
later sweep claims -> past twice its maximum age, any kind -> cleared unread, error log
later sweep -> kind this release does not know -> left in place
```

A message whose retry belongs entirely to something else keeps no body
(`NON_RETRYABLE_EMAIL_LOG_TEMPLATES`), so its `FAILED` row is never replayed.
`booking-review-approved` keeps none either, though it holds no token and no
other job sends it (ALP-1281): the officer is told at once and contacts the
member, so a later replay could ask for money already paid.

Five unmuteable admin alerts are retried by their owner when nobody received
them (`isCallerRetriedAlertTemplate`): the settlement-figure alert and the
late-cash notice by their markers (#4446, ALP-1131), and the unrecognised and
unmatched Stripe payment alerts (#4647, `INV-INT-032`, `INV-INT-033`) and the
dispute alert (#4911, `INV-PAY-154`) by Stripe's redelivery, after the delivery gives
its once-ever claim back and fails the webhook. They keep their bodies, so the
retry is split by who received the alert (#4669):

```text
some recipient got it -> owner sees sent -> each lost copy's FAILED row replayed by the cron
nobody got it -> attempt's FAILED rows lose their body (one transaction) -> owner retries
nobody got it, cron already claimed a copy -> release rolls back -> cron replays every copy, owner keeps its claim
```

The release runs before the sender returns, so before the owner can retry,
and normally long before the cron's 15-minute backoff lets it select the rows.
A send that hangs past that is the race: the release and the cron's guarded
claim each take the row lock, so exactly one wins each row, and a copy the
cron won rolls the whole release back. The release reads a row as the cron's
only if it is past its first attempt and still holds a body, the cron's own
selection: a copy the environment gate wrote straight to the retry ceiling
without one is not the cron's. Dropping the body rather than writing the retry
ceiling keeps released rows out of the email-failure review queue: their owner
is already re-sending them.

Stated limits. A copy can go out twice in two ways, both chosen over losing
the alert: the release fails outright, or the process crashes or restarts
after a copy's `FAILED` row was written and before the release commits. Either
leaves the rows holding their bodies while the owner is told nobody received
it, so the owner retries and the cron may replay as well. When the cron claimed
a copy first, the owner stamps the alert sent, so delivery then rests on the
cron's three attempts, about an hour of backoff, rather than the owner's longer
retries; a copy that exhausts them lands in the email-failure review queue. In
both nobody-received cases the `email.admin-alert-undeliverable` escalation is
still written: it means nobody received the alert at send time, not that nobody
ever will.
Pinned by `caller-retried-alert-replay.test.ts` and, against a real database,
`caller-retried-alert-release.realdb.test.ts`.

The Stripe webhook fails even when the claim give-back fails: the delivery
gives back its own claim, by its exact stamp, again. A sent alert whose
`alertedAt` write fails keeps its claim and a sent marker, so the event
completes and no redelivery sends it again (#4670). A claim call that throws
may still have committed its write, so the delivery gives back the stamp it
tried to write, a no-op if nothing landed, and fails the webhook; the
redelivery claims afresh and sends (#4679).

To verify: retry backoff, suppression handling, durable recipient identity,
direct/inherited mailbox drift, revoked-authority fail-closed behavior,
page-fragment/bearer preservation, rollback isolation, which business-critical
emails require admin alerts, and that the four reasons a message went unsent —
the club's own "No emails" switch, an environment-safety suppression, an
unconfirmed environment, and a provider failure — stay distinguishable
(INV-CONFIG-004).

## Xero Outbox And Reconciliation Lifecycle

An organiser-paid bank-transfer place's extra invoice follows the existing
supplementary-invoice outbox, anchored on its change (#4299, `INV-PAY-148`). Its
queued create is committed with the edit; provider failure retries the same
change, and cash reconciliation adds only the extra's actual receipts to the
place. Its original combined-invoice share is retained.

`ORGANISER_EXTRA_ADJUSTMENT` releases unpaid extras before policy refunds.
Waivers start `PENDING`; refund notes start `WAITING_PAYMENT` and become
`PENDING` only when the matching bank-transfer hand-back is `COMPLETED`. The
worker claims `RUNNING` before provider work and completes under that claim.
A run that stalls past Reset stale running still records its credit note,
re-taking a FAILED row under a fresh claim or leaving a re-queued one to its
queued run, and is otherwise traced, never lost (#4655, below). A run that
loses its claim after recording its note makes no further allocation or
payout (#4680, below).
A full release of an invoice with no payment or credit voids it; any other
release allocates a credit note. A still-queued extra invoice a release covers
whole goes from `PENDING`, `WAITING_PAYMENT` or `FAILED` to `SKIPPED` and is
never raised. Cash that races a release
is recognised and its policy refund reserved. A reversal of cash already partly
refunded raises a `REVIEW` row (`FAILED`, not replayable) that a treasurer
resolves in Xero Operations.
Refund notes target the invoice that held each paid share and wait for its
unpaid-balance waiver to finish before payout. The organiser's app
notice is a separate durable email row, sent by the email retry lifecycle.

A school's corrected email and phone (#5245) queue one
`ORGANISATION_CONTACT_DETAILS` row (CONTACT UPDATE, anchored on the
`Organisation`) in the edit's own transaction, and only when the school already
has a Xero contact. The row carries no details: the worker reads them when it
runs and sends `contactID`, `emailAddress` and `phones`, never `name`. A row a
later correction superseded closes `CANCELLED` unsent; a row that finds no
contact closes `SUCCEEDED` as a no-op; a provider failure leaves it `FAILED` and
replayable, and the officer's Retry (or Xero Operations') returns it to
`PENDING` for the outbox.

A Stripe fee, payout or payout return (#4997, `INV-INT-053`) is queued as one
`STRIPE_FEE_POSTING`, `STRIPE_PAYOUT_TRANSFER` or
`STRIPE_PAYOUT_RETURN_TRANSFER` row (`PENDING`, anchored on its insert-only
`StripeXeroPosting`), only while the poster is switched on, and a return only
once its payout's transfer is `SUCCEEDED`. The worker claims `RUNNING`, then:
switched off -> `CANCELLED` (`POSTING_SWITCHED_OFF`, never re-sent when switched
on again); dated before a start date moved past it -> `CANCELLED`
(`BEFORE_POSTING_START_DATE`); a payout Stripe failed
before its transfer -> `CANCELLED` (`PAYOUT_FAILED_BEFORE_SEND`). Each of these
three cancels with no Xero call when no earlier run sent anything; after a send
whose answer was lost the worker looks the reference up first and a match goes
`SUCCEEDED` (adopted), so only "Xero holds nothing" cancels. A payout or
return dated on or before Xero's lock -> `FAILED` (`XERO_PERIOD_LOCKED`) with
no Xero call, so the scan never re-drives it: Retry returns it to `PENDING`,
where the worker re-reads the lock and the payout, and Resolve in Xero closes it
for good; a fee Xero keeps refusing for a lock the app cannot read -> `FAILED`
(`XERO_PERIOD_LOCK_UNEXPLAINED`); a reference Xero already holds in a form the
app cannot adopt -> `FAILED` (`XERO_REFERENCE_CONFLICT`); a document created or
found by its reference -> `SUCCEEDED` with its link. A locked fee is never
held: it is sent dated the first open day.

The outbox scan (`processQueuedXeroOutboxOperations`) and the retry scan
(`processQueuedXeroOperationRetries`) read `PENDING` rows oldest first, ordered
by `createdAt` then `id` (#4663). `createdAt` comes from JS time, so rows queued
in one millisecond tie (every row under the frozen test clock), and without the
`id` tiebreak a tie fell to PostgreSQL's physical row order. The `id` is a cuid,
so a tie breaks deterministically but not in insertion order: nothing may rely
on first-in-first-out within one millisecond. A test that runs the worker with
`limit: 1` reads the row the worker holds, or makes its target the only eligible
row, and never assumes which of two tied rows is first.

```text
local business event -> Xero outbox operation queued
  one ACTIVE (PENDING/RUNNING/WAITING_PAYMENT) operation per correlation key
  (#1354): a start that loses the insert race takes the winner's active row.
  If the winner has already finished (#4338): newest row for the key FAILED,
  unresolved or closed by the converge below -> it inserts its own row and
  makes its own Xero call, as a retry a moment later would (at most 3 inserts);
  SUCCEEDED, CANCELLED, PARTIAL (its Xero object exists) or FAILED with an
  officer's resolved-in-Xero mark (done, `INV-INT-025`) -> the unique
  violation is thrown, as before. On a caller's transaction (not the root
  client) the violation is thrown at once: it has aborted the transaction, so
  nothing can be read. Limit: after a FAILED winner the extra call can fail
  too and add one FAILED row toward the repeated-failure alert; an
  applied-credit allocation's is closed by the converge below
two callers on one row (the hand-off above) each record their own outcome of
  the same keyed Xero call (#4356, INV-INT-029): an outcome never replaces a
  better one. A failure, or a FAILED or CANCELLED completion, never lands on
  SUCCEEDED or PARTIAL; PARTIAL never lands on SUCCEEDED; SUCCEEDED lands on
  any row no claim holds, one resolved in Xero included: it leaves the mark,
  keeps the links and, if it recorded a Xero object, alerts the officers once
  per operation after commit (#4374). None but SUCCEEDED lands on a repair's
  marked RUNNING claim unless written onto that claim. Every outcome carries
  the claim it was made under (its RUNNING row's `startedAt`, #4373), and
  none, a success included, lands on a RUNNING row another claim holds: a
  stale-reset or failed attempt's late outcome never lands on the retry's
  claim, so the row stays RUNNING for the retry and the booking invoice
  retry's settle-time fence. A failure (or a FAILED completion) lands only on
  its own claim's row: RUNNING or FAILED under its `startedAt` (#4673); never
  PENDING, WAITING_PAYMENT, SKIPPED or CANCELLED (a withdrawal cancels a FAILED
  row keeping its `startedAt`, PR #4687), nor a row another claim ended. So
  does a CANCELLED or PARTIAL completion (#4686; a PARTIAL also on its own
  claim's PARTIAL); a PARTIAL refused anywhere but its own claim's recorded
  success or a later claim's RUNNING row has its Xero object warned, audited
  per refused delivery (`xero.operation.late_partial_not_recorded`) and
  alerted once, each naming what did not finish, never linked; one naming an
  unfinished step (a PARTIAL only) is traced even on a SUCCEEDED row
  recording its object or one held RUNNING by a later claim (which still
  records its links), since that run may not have redone the step - officers
  check in Xero before doing it by hand; a PARTIAL row on that object already
  shows its own unfinished step, so it ends the trace. A
  refused write answers null: no link, no repeated-failure alert; the outbox
  counts it skipped and exposes no subscription charge error, and an
  additional-capture refusal stamps no code and alerts no officer. Limit: the
  membership cancellation credit note's retry takes no claim and runs under the
  reset row's `startedAt`, so a stalled first run's late failure can still
  replace that retry's own failure (an error refreshed, the row FAILED either way)
worker claims operation -> provider call -> success or retryable failure
  the claim is built from the row's immutable queueType column, and the stored
  request is read only as a queued request for it (#5228, INV-INT-041); a
  PENDING row whose request names no queue type is left out of the scan
  (never fills a batch), counted unclaimableRequest, the cron run warns
pre-HTTP refusal (outage cooldown, daily limit, environment gate) -> the
  claim's RUNNING, or the handler's self-failed FAILED, row -> PENDING, its
  request the stored one if still a queued request, else the queued request
  the dispatch claimed, in one compare-and-set (#2423, #5228); none to leave,
  or the row changed -> it fails as any error does
success -> SUCCEEDED clears lastErrorCode and lastErrorMessage, so an earlier
  wait's or failure's code is not shown on it (#4049); PARTIAL keeps them
worker finds the operation must wait (busy) -> RUNNING -> PENDING: returns
  to PENDING without failing, status-guarded; the billed-offset wait makes no
  Xero call; lastErrorCode is the wait's code or null
  card booking invoice whose applied-credit allocation must wait (#5204): the
  queued run keeps its outcome on the row, then RUNNING -> PENDING; the next
  run replays against the linked invoice and completes SUCCEEDED with it
  billed-offset note waiting for its edit's own note (#3954): code
  BILLED_OFFSET_AWAITING_OWN_NOTE, rechecked every
  BILLED_OFFSET_OWN_NOTE_RECHECK_MS; at BILLED_OFFSET_OWN_NOTE_WAIT_MS from
  createdAt -> FAILED for a person (an operator's retry raises it unwaited)
  it waits only when its edit expected an own note; a note the repair pass
  queues reads that from the edit's history row (#4049)
  group invoice raised and bound but its email owed (#4919): code
  GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED, the owed marker kept in
  responsePayload, rechecked every minute; the re-drive only asks Xero to
  email it, under lock(1), and an operator's retry of a FAILED row does too
supplementary invoice WAITING_PAYMENT on a card ask's intent (INV-PAY-104;
  an officer's or the repair tool's own actions on it are not drawn here)
  -> that intent captured and the money kept -> the others naming it billed
     with it fit the capture -> PENDING (released)
       they would not -> CANCELLED, STALE_WAITING_PAYMENT_CAPTURED, an
       officer told
  -> that intent captured and refunded -> left WAITING_PAYMENT for the reaper
  -> a later request supersedes the ask and carries its balance (#3403,
     INV-PAY-140) -> stays WAITING_PAYMENT, re-pointed at the request that
     absorbed it (`parkedFromPaymentIntentId` keeps the first intent), under
     the change's and the carrier's keys, guarded on status, intent and
     correlation key: by the supersede's cancel step, by the minter before it
     returns its secret, by an edit leg parking on a failed ask, and by the
     reaper before it would retire it
       -> booking ended, change already linked or another invoice queued, the
          carrier would bill more than it asks, or the payload unreadable ->
          left as it was
       -> the carrier already captured -> released at once (unpaid where its
          receipt records the capture)
  -> re-pointed, and the FIRST intent is then captured and kept (a declined
     ask paid from a stale tab) -> returned to that intent, then released
  -> a price reduction retires the chain -> CANCELLED,
     ADDITIONAL_ASK_RETIRED_BY_REDUCTION (INV-PAY-120)
  -> the pay door closed and nothing carries it -> CANCELLED,
     STALE_WAITING_PAYMENT (the reaper; a capture of that same intent
     revives it, and a treasurer's keep does that inside its claim for the
     row on the anchor it holds, queuing an unpaid row's receipt there, or,
     where the capture does not cover it -> CANCELLED,
     STALE_WAITING_PAYMENT_CAPTURED in that same claim, the officer told
     after it commits, #5220; while a supersede's cancel of that intent is still in
     flight the reaper keeps it, and the cancel's last step moves it, #4665)
inbound webhook/event recorded -> reconciliation worker processes event
  PROCESSING left by a dead worker past the webhook lease -> RECEIVED
  (INV-INT-039): the worker's takeover before it selects a batch, or a
  Replay, in one updateMany guarded on status and the stale updatedAt (one
  winner, a loser skips or answers 409); the winner deletes its xero dedup
  row in the same transaction, so the reprocess applies the event; after
  three dead attempts on its RUNNING WEBHOOK_RECONCILE row the worker leaves
  it PROCESSING for Replay
  its WEBHOOK_RECONCILE row is this attempt's own (INV-INT-038): an INBOUND
  row left RUNNING past the stale threshold by a dead attempt is re-claimed
  in place under a fresh startedAt (one guarded write, one winner; the dead
  attempt's late outcome refused); a live one fails this attempt as in
  flight -> event FAILED, retried after its backoff
failure -> retry/backoff/admin visibility
FAILED/PARTIAL -> officer marks it resolved in Xero -> done: status unchanged,
  never retried, requeued or re-minted beside (INV-INT-025)
  refused while the operation is RUNNING, a live copy of it is queued, or a
  queued retry of it overlaps the mark (the mark is then withdrawn)
  refused for applied-credit allocations and deallocations (retry-only)
  a FAILED payment refund-note create naming no note (#4421, INV-INT-028):
  the mark needs the Xero note's number, checked in Xero first, and records
  the note's id and number with it and the payment's live refund-note link,
  under lock(1) then the Payment row, in one status-guarded claim (FAILED,
  "naming no note"); refused, nothing written, when a retry of it ran since
  the read, a run already raised its note (its retry or a same-key create,
  SUCCEEDED or PARTIAL), a live copy is queued, or another create row or a
  link records that note, or for a number sent to a row that takes none; a
  withdrawn mark takes the note and retires the link (audited; a failed
  withdrawal alerts); a PARTIAL row naming no note and an unreadable amount
  are refused (Mark non-replayable)
  a FAILED or PARTIAL reversal invoice of a failed card refund, not yet linked
  (ALP-1102, INV-INT-054): the mark needs the number of the invoice made in
  Xero, checked there first and then linked, or the officer's word that none was
  made; refused, nothing written, when the row changed since the read, a retry
  is running, or the invoice is recorded for something else. Resolved without
  either (an older release) -> still on the active failure list, still counted
  as on its way, until an officer says. None made -> a number, if the invoice
  turns up; the first mark and reason stay. A number -> another number, once
  every reversal invoice on record for the refund was voided or deleted in Xero
  (ALP-1160), by its recorded status; never "none was made". None made ->
  neither, when the app's own stalled run comes back with an invoice: the row
  asks again, naming it (`recordCreatedReversalInvoice`)
SUCCEEDED -> SUCCEEDED (ALP-1160): a failed card refund's reversal invoice whose
  every invoice on record was voided or deleted takes the number of the one made
  in its place. Only its link and an audit entry say so: the row keeps its
  status, its own invoice and no resolved mark, and no Retry runs it
RUNNING -> FAILED with REVERSAL_INVOICE_UNRECORDED (INV-INT-055), written by the
  run whose invoice Xero made and the app could not record, in the write that
  names it; another run's claim on the row ends there. No Retry, Requeue or Retry
  all; Mark failed and the stale reset keep the code -> an officer's answer
  clears it ("none was made", or another number, only once Xero shows the named
  invoice voided or deleted, or it is another failed refund's), or a run that
  records its invoice does
RUNNING -> FAILED when a run finds its close already has another reversal on
  record: Retry finishes that one, making no second invoice
  the create's own call, stalled past a Mark failed and a resolve recording a
  note, then answers (#4426): its note is recorded only under a
  guarded claim refusing a row whose resolve recorded a note -> lost:
  nothing written (the row keeps the officer's note, no link, no pointer), no
  settlement, no completion; the same note as the officer's -> nothing more;
  any other -> one `xero` audit row and one XERO_SUCCESS_AFTER_RESOLUTION
  alert naming it. After a plain resolve (no note recorded) or a Mark failed
  with no resolve the late note lands as any success does (-> SUCCEEDED)
RUNNING payment refund-note create -> Xero returns its note -> the record
  (#4656, INV-INT-028): the Payment row, the row's claim, then no other create
  row may record the note (-> rolled back, FAILED as before); a record that
  cannot get its locks in its 30s budget writes nothing, and the row stays
  RUNNING under its claim (or FAILED, if Mark failed reached it first), never
  failed by the create, but stamped REFUND_NOTE_UNRECORDED first (#4688,
  INV-INT-035): one `xero` audit row and one XERO_SUCCESS_AFTER_RESOLUTION
  alert name the note -> Mark failed or Reset stale running -> FAILED, code
  kept -> Resolve by hand with its number, never Retry (Retry, Requeue and
  Retry all refuse it). Until that resolve, at any age, every other refund
  note on the payment waits in PENDING before sizing (REFUND_NOTE_AWAITING_RESOLVE,
  which the outbox scan and retry drain space out, #4692), Retry refuses the
  payment's refund-note creates and the nightly self-heal queues none; the
  resolve's mark lifts it, as does the note being linked on the payment through
  another row, and a withdrawn mark restores it. A queued retry
  whose inline create ends so fails its REQUEUE row; one whose note a resolve
  kept out, or already records, closes it CANCELLED (`resolved-in-xero-after-run`);
  never SUCCEEDED. A record that committed but answered P2028 finishes as
  recorded
CREATE or ALLOCATE RUNNING -> request ended at its time limit, its connection
  dropped, or a 5xx on any try -> FAILED, XERO_WRITE_UNANSWERED (ALP-1198,
  ALP-1270, `INV-INT-058`). A dead worker's, reset as stale
  (ORPHANED_STALE_RUNNING), is held the same way. A refusal, or a connection that
  never opened -> FAILED under its status or no code, and holds nothing. A
  stalled run that comes back after the reset and records PARTIAL clears that
  code, unless a step of its own went unanswered. A credit note's Retry sends on
  a row of its own: while that one is unanswered, Retry on any other row of the
  note is refused (409), and settling it settles them, whatever code it carries
  (`readNoteSettlement`; a note sized from the payment only where that send went
  unanswered). So does a send that made the note, SUCCEEDED or PARTIAL; for a note
  sized from the payment, only where it finished after the other was made. A
  change's account credit note is one note under both its keys
  (`documentKeys`). A retry belongs to the row it names, never to another refund's that
  shares its key (`refundNoteRetryGroups`). Until a later run or an
  officer settles it, a queued copy of the same document -> CANCELLED
  (`earlier-send-unanswered`), and the payment's refund notes -> back to PENDING
  (REFUND_NOTE_AWAITING_RESOLVE), with no Xero call. A group's replacement
  invoice -> back to PENDING (GROUP_INVOICE_AWAITING_EARLIER_ATTEMPT) while an
  earlier invoice of the same settlement is so, or is RUNNING. Retry all refuses
  it, and a credit note any send of which failed so before the ending had a code
  and is not settled; Retry on the row itself runs it, and a group's invoice only 10 minutes
  after it failed. A copy queued after an officer resolved the row -> CANCELLED
  too, so a credit note's or an invoice's second copy never goes out
the same row -> resolved: a note that backs a member's credit takes its number,
  and a booking change's extra invoice its number or "billed another way". A
  group's, an entrance fee's and a subscription's invoice, and an age-group
  change's credit, refuse Resolve, also where the row failed so before the
  ending had a code (`endedInDoubtBeforeCodes`)
a booking's own invoice, unanswered -> an officer gives its number -> stays
  FAILED, the invoice named on the row, and its own Retry is queued -> RUNNING
  -> SUCCEEDED: the worker links the invoice it was given and sends none, then
  takes up any payment on it. Never marked resolved. A task finance needs is
  saved with the link; one that cannot be saved -> FAILED, not linked, and Retry
  runs the whole path again. The invoice voided in Xero
  before it is linked -> FAILED, naming none; the next Retry makes a new one
a booking's own invoice, answered (ALP-1294) -> still RUNNING, the invoice named
  on the row by the app -> its link saved, the mark cleared -> SUCCEEDED or
  PARTIAL. A run that ends before the link -> FAILED (or PENDING, given back),
  still naming it, and its next run links that invoice and sends none. The id not
  written -> FAILED, XERO_WRITE_UNANSWERED, before any payment or email
a booking's own invoice, the booking cancelled before it was sent and nothing
  captured settled by the cancel (`INV-PAY-194`) -> CANCELLED
  (`cancelled-booking-owes-no-invoice`), by the outbox or by Retry; paid wholly
  with account credit, all of it given back -> CANCELLED
  (`cancelled-booking-credit-given-back`). An earlier send of the row went
  unanswered (ALP-1270) -> Retry looks in Xero by the booking's reference first:
  none there -> CANCELLED as above; one there, or Xero not readable -> FAILED,
  XERO_WRITE_UNANSWERED, asking for its number
an applied credit's remainder note, unanswered -> CANCELLED
  (`made-by-the-allocation`) by an officer's Retry: nothing is sent, and the
  allocation makes the note once on its next run
a row whose document Xero made and whose later payment or allocation went
  unanswered -> PARTIAL, XERO_WRITE_UNANSWERED: it holds no copy, and neither
  Retry all nor the booking repair repeats it
card refund note RUNNING -> CANCELLED (`skippedAwaitingOfficer`) when its run
  finds all it would raise held by a voided or retired note (#6010,
  `INV-ADDPAY-069`): no Xero call, Retry refused (409), shown as "Waiting for an
  officer". Held in part, it raises the rest and ends as usual
retired refund-note link, marked DELETED -> live only through explicit Undo
  retirement (#5678, `INV-PAY-189`), never an ordinary live sync. Requires the
  original live note, no replacement, and the guarded retirement claim. Once a
  real void is recorded (stored VOIDED) the link is voided, not retired: no
  Undo, and the ordinary voided-note answers apply;
  account-credit notes are excluded. A real Xero void still applies afterwards.
voided or retired card refund note, unanswered -> answered `fresh-note`,
  `recorded-in-xero` or `none-needed` by one officer, once (#6010,
  `INV-ADDPAY-069`; a retired one never `fresh-note`); unanswered -> `spare` by
  the nightly check once live notes cover the payment. `fresh-note` queues a new
  note PENDING. `none-needed` -> `spare` when it holds nothing any more.
  `none-needed` -> unanswered, its reason kept and shown, when a card refund on
  the payment fails and the app cannot tell which refund the answer was about,
  or when the nightly check finds the answer overtaken (`readOutlivedNoneNeeded`);
  any answer -> unanswered, for the money it did not settle, when an officer gives
  the number of a failed refund's reversal invoice (`askAgainForReturnedMoney`,
  `INV-INT-054`), what "a new note" and "already made" settled staying off the
  note's amount for good (`cardRefundVoidSettledCents`);
  `none-needed` is refused (409) while such a refund is still being put right and
  another note covers part of it, and so is either other answer there when
  another voided note is left holding less than its share. No
  other way out. The new or recorded
  note, voided in turn, starts again as unanswered
RUNNING -> Reset stale running -> FAILED, then the organiser adjustment's
  stalled create answers (#4655, `INV-INT-034`): its note is written on the row
  before any allocation only where no other note is recorded and the row is
  this run's RUNNING claim, or unresolved FAILED -> RUNNING under a fresh claim
  in the same write (#4672: this run allocates or pays out and completes or
  fails the row under that claim; Resolve and Retry refuse it meanwhile; a
  dead process is reset again), or unresolved PENDING (a Retry queued it in
  place: this run stops, counted skipped; the queued run continues from the
  note, raising no second one) -> otherwise (resolved by hand, a retry's
  RUNNING claim, another note recorded, closed): nothing written, the run
  returns without failing the row; the same note -> nothing more; any other ->
  one `xero` audit row and one XERO_SUCCESS_AFTER_RESOLUTION alert naming it
RUNNING (the organiser adjustment's note recorded on its own claim) -> Reset
  stale running -> FAILED while the run waits on Xero, then perhaps Resolve or
  Retry or a later claim (#4680, `INV-INT-034`): before each resize,
  allocation, settlement, refund payment, or completion with nothing
  allocated or paid by the run, the run reads the row RUNNING under its own claim
  (`holdsXeroOperationClaim`); lost -> no Xero call, no outcome written, the
  run counted skipped and the row left as it stands (FAILED, resolved or not;
  PENDING for its queued run; RUNNING for the later claim), one `xero` audit
  row, and on a row resolved by hand one XERO_SUCCESS_AFTER_RESOLUTION alert
  naming the note. A call already in flight when the claim is lost completes
  as any success does (`INV-INT-029`)
credit-note allocation refused by Xero as more than the note has left (#4218)
  -> FAILED with code CREDIT_NOTE_SPENT_OUTSIDE_APP when a read of the note
  afterwards CONFIRMS it was spent outside the app. Xero's refusal is the
  trigger (a read made beforehand could lag an edit and fail an allocation Xero
  would accept) but not proof: the app's own earlier allocation, whose
  completion was never recorded, is refused the same way. So the original error
  stands, unnamed, when the read fails, shows the note now has enough, or shows
  this invoice already holds an allocation of at least the slice. The row stays
  replayable and the named code still counts as refused by Xero
  (xeroRefusedOperation); a retry sends the allocation again and should go
  through once the credit is restored in Xero. Applies to every credit-note
  allocation; for an applied-credit allocation the next arm then converges and
  closes the row instead
applied-credit allocation raises that named failure (#4219) -> the worker
  converges the credit ledger with Xero (write the lot down, release the
  booking's applied credit, shrink or delete the unsent slice, close the slice's
  failed allocation rows through the resolution fields and mark them
  non-replayable), then plans again; the operation completes SUCCEEDED when
  nothing is left to allocate. A converge that finds a concurrent run already
  converged closes the caller's own failed allocation row the same way, and
  audits the close, since it failed after that run's close (#4338). It closes
  it only when that run's write-down and release for this booking and note
  exist; otherwise the row stays FAILED. Only credit Xero shows spent on an invoice or
  payment the app has no record of counts. Fails closed (original failure
  stands) when it cannot account for the discrepancy
inbound credit-note event or the backstop sweep finds the note funding a lot (#4270)
  -> the mirror writes down the free part of the lot Xero shows spent outside the
  app, or restores what it wrote down when Xero shows the spend undone (an
  additive `ADMIN_ADJUSTMENT` row and one audit row, member credit lock only).
  Defers a note changed under two minutes ago (a sweep recheck follows), a note
  with allocation work in flight, and writes nothing for a note that is not
  AUTHORISED or PAID, whose list does not add up, or that funds several lots
queued retry (REQUEUE) RUNNING -> CANCELLED when its operation read as resolved
  in Xero (before the claim, or the claim lost to the resolve); nothing ran
outbox copy RUNNING -> CANCELLED when a sibling for the same document was
  resolved after the copy was queued; no Xero call
retry claims original FAILED/PARTIAL -> RUNNING -> handler completes it
  the claim needs the row unresolved and replayable: a resolve or a mark
  non-replayable after the retry's read makes it lose, with no write and no
  Xero call (#3635, #4256)
  handler throws before completing -> original RUNNING -> FAILED with the
  run's error (guarded: still RUNNING, still this claim's startedAt) (#3462)
  queued retry (REQUEUE) -> FAILED, naming the original and its status
Booking invoice linked, card payment refused and a later check fails
  -> PARTIAL with the payment fault and unfinishedBookingId (ALP-1300).
  The claimed repair below first repeats the linked invoice checks, including
  credit allocation, without closing the row. A changed link stops the repair.
  The link's record keeps cardPaymentAtLink (failed or unanswered) too, so if
  that PARTIAL write is lost and the row ends FAILED, its replay moves it to
  PARTIAL instead of SUCCEEDED, and the next Retry runs the repair. A step
  Xero never answered keeps XERO_WRITE_UNANSWERED on the row (INV-INT-058)
  through every Retry that stops (a repair worker that dies leaves
  ORPHANED_STALE_RUNNING instead, which is read the same way). A Retry that stops, at the invoice checks, at the look
  in Xero or at the payment, adds its own error after the time-out's words.
  A kept late payment whose refund note check also fails stays PARTIAL too;
  its own worker retries both steps against the linked invoice.
PARTIAL invoice payment repair, refund-note repair or modification
  credit-note repair claims PARTIAL -> RUNNING with code
  PARTIAL_REPAIR_RUNNING (#4256, #4259) -> invoice repair records the
  payment -> SUCCEEDED, or PARTIAL while an invoice-email fault remains (its
  message says so; no repeated-failure alert); the refund-note leg completes
  its own row; the modification note repair reads the plan's allocation links
  under the claim, allocates the rest, re-reading its claim before each (lost
  -> no further call, row left as the operator set it) -> SUCCEEDED
  (allocationError cleared; before #4259 it never closed its row). Every completion is guarded on the
  claim (still RUNNING, still its startedAt), so it never lands over an
  officer's Mark failed
  handler throws first -> RUNNING -> PARTIAL, payload kept, with the run's
  error (guarded on the claim), so the row stays repairable. Where the claimed
  row's last run ended unanswered or died (or the invoice link says the card
  payment went unanswered), the code is XERO_WRITE_UNANSWERED and the new error
  follows the time-out's words (ALP-1300)
  process dies mid-repair -> stuck RUNNING -> Mark failed / Reset stale running
  -> PARTIAL (above) -> Retry repairs it, under the payment's one key; for
  an extra invoice, a payment the dead run already recorded (a live payment
  link for the invoice at the repair's amount; a DELETED or other-amount one
  does not count) closes the row with no Xero call; Xero refusing an
  overpayment -> resolve in Xero
  booking invoice (ALP-1300) -> the repair reads the invoice in Xero before it
  pays, whatever the last error: a live payment under the app's own reference
  (the create's, the repair's, or one an earlier repair send stored),
  or the one the repair's own PAYMENT operation recorded, is linked and closes
  the row, nothing sent (not one another writer linked as a credit-release or
  additional-capture payment); one of ours at another amount, or a failed
  read, sends nothing and stays PARTIAL. None of ours there: one live on
  the invoice just read at the exact cents, linked or not, whatever the last
  error, and neither another writer's (by its link, or the reference of
  one of the booking's additional captures) nor there before an officer named the
  invoice, closes the row with nothing sent and a
  PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT task, raised first (ALP-1312); so does one of ours by reference that an
  unrecorded credit-release or additional-capture send matches too. No such
  payment: it pays, then reads the invoice once more before it links the
  answer (ALP-1312). There, live, at the exact cents -> SUCCEEDED. At other cents
  -> PARTIAL with that said, no link. Not there ->
  PARTIAL with CARD_PAYMENT_NOT_ON_INVOICE, no link: Xero can repeat an answer
  for some 6 minutes, so Retry after ten. Not readable -> PARTIAL with
  XERO_WRITE_UNANSWERED, no link, and the next Retry finds it by reference
  completion lost its claim -> row stays as the operator set it; the retry says
  "Retry it once to close it", never "Repaired"
  Reset stale running reports FAILED and PARTIAL counts separately
  rows repaired before #4256 stay PARTIAL; one retry closes them (a
  modification note's every allocation already linked: no Xero call, #4259)
FAILED refund-note repair claims FAILED only -> RUNNING, with code
  REFUND_NOTE_REPAIR_RUNNING (#4356); a lost claim -> "already claimed". A
  throw before completion, or a stale reset of a dead run -> FAILED; a
  refund-payment failure completes PARTIAL first. The outbox's busy and
  cooldown un-claims never return a marked claim to PENDING
mark non-replayable on FAILED/PARTIAL only, status-guarded: a retry that
  claimed the row after the officer's read -> 409, nothing written, no audit.
  A supplementary invoice's mark is written under its changes' keys and refused
  the same way where a row of its key is PENDING or RUNNING, or ran meanwhile.
  Its resolve is refused where any row of the same changes is, or is
  WAITING_PAYMENT (INV-PAY-183, ALP-1179)
queued retry (REQUEUE) of an operation marked not replayable -> CANCELLED,
  skipped "not-replayable"; nothing ran
stale RUNNING (> 15 min) -> FAILED by an officer's Mark failed (one row) or
  Reset stale running (all), code ORPHANED_STALE_RUNNING; then retryable;
  never PENDING, so an execution request a dead run saved is never left there
  (#5228)
  a PARTIAL repair's claim (code PARTIAL_REPAIR_RUNNING) -> PARTIAL instead,
  payload kept, code ORPHANED_STALE_RUNNING; Retry repairs it again (#4256)
retry of an outbox-run row (group invoice and its VOIDs, kept late capture,
  membership subscription invoice, a change capture's receipt) -> the SAME row back to PENDING, same
  correlation key, status-guarded; the outbox claim runs it. Refused (409, no
  write) when a sibling for the same document was resolved in Xero after the
  row was queued, which the outbox would cancel unsent (#3994), and (#5228)
  when the request it would leave is not a queued request for the row's
  column: the row stays FAILED or PARTIAL for an officer. A subscription
  invoice is also refused when its charge already has a Xero invoice or needs
  none (#3971)
  the organiser adjustment, the applied-credit allocation and deallocation and
  a late capture's released change invoice also go back on the SAME row
  (a retried change invoice: the row it was first queued on)
a change's supplementary invoice, or a second ask (INV-PAY-183) -> the queued
  row stays FAILED and each Retry sends on a NEW row (SUCCEEDED, PARTIAL or
  FAILED) under the queued row's correlation key and amounts; the newest FAILED
  row of the key is the one offered. Refused (409, no write) where that could
  bill part of the money or bill it twice
  stalled RUNNING -> Reset stale running -> FAILED -> Retry -> PENDING, then
  the stalled run fails late (#4673, INV-INT-029): refused, the row stays
  PENDING with no error, the stalled run counts it skipped, and the queued run
  writes its own outcome; once the queued run has failed under its own claim,
  the stalled failure leaves its error as it is, and a pre-HTTP cooldown
  refusing the stalled run gives back to PENDING only its own claim's RUNNING
  or FAILED row, never the queued run's FAILED one (PR #4687); a late
  CANCELLED or PARTIAL is refused the same way (#4686): the row stays PENDING
  for the queued run, and a PARTIAL's Xero object is audited per delivery and
  alerted once, not recorded; a queued group invoice whose settlement already
  points at an invoice closes SUCCEEDED on it (#4710), never left RUNNING
PENDING, never claimed, unresolved, request naming no queue type (left by a
  give-back before #5228) -> FAILED, code QUEUED_REQUEST_RELEASED, by the
  owner's `pnpm run xero:stuck-queued-report --release <ids>`, for exactly the
  reviewed ids, all or none, and refused with nothing written unless they are
  exactly the releasable rows found in its transaction (#5368); request,
  response, Xero ids and keys kept; then Retry, which sizes a refund note on
  today's cover
primary booking invoice create saves its link -> worth gap check (#3980,
  INV-PAY-136), and again on its "invoice already exists" replay
  a second save of the same invoice stores nothing -> re-check from the first's
  shortfall anchored on a marked edit outside the create's snapshot that
  moved money, with no review
    -> supplementary invoice operation queued PENDING (once per anchor set:
       the gap's own is left alone while queued, sent or FAILED and unmarked;
       CANCELLED, SKIPPED or SUCCEEDED with no invoice, it is queued afresh;
       marked by an officer, the REVIEW operation below answers instead,
       unless the mark gave its number and it stands in Xero (ALP-1198);
       one a person resolved bars the invoice, ALP-1257),
       paid from cash the primary left, else unpaid; a later card capture of
       the anchor's own ask is recorded against it by its own receipt (below)
  overcharge, or a shortfall no marked edit anchors -> REVIEW operation
    PRIMARY_INVOICE_WORTH_GAP written FAILED, replayable false (Retry
    refused); one per booking, invoice and direction
    overcharge -> treasurer acts in Xero, then Resolve (fixed in Xero)
    shortfall, open -> every scheduled outbox run asks the check again; once
      nothing else bills those edits, the invoice is queued and the task closed
      by the app in one transaction (manuallyResolvedById null, reason "The app
      sends this invoice itself", naming the operation; ALP-1257)
    shortfall, open -> treasurer chooses Resolve FIRST, then bills by hand;
      terminal: the app never queues that shortfall
    shortfall, closed by the app -> Resolve refused (409); its invoice refused
      -> stays closed, Retry sends it; that invoice marked without giving its
      number -> open again
      (never on a cancelled or deleted booking);
      withdrawn, skipped or ended with no invoice -> queued afresh
    each time the app queues that invoice, the booking's card receipts FAILED
      for want of it (gap-review-task, gap-invoice-not-in-xero), with no stored
      decision and no officer's mark -> PENDING, in the same transaction; they
      wait for the invoice and are recorded once it is in Xero (ALP-1257)
    that invoice refused by Xero (FAILED), then sent by its Retry -> once its
      link is stored, those receipts refused beside it -> PENDING, unless an
      officer marked either (ALP-1328, INV-PAY-191)
    a card receipt for a change in the shortfall, or one that carried its unpaid
      balance (INV-PAY-191), more than its invoices have room for, while the app
      may still bill the shortfall (gap-review-task) or send its missing invoice
      (gap-invoice-not-in-xero) -> FAILED whole, so its rest is not lost,
      whichever invoice comes first. Any other receipt is recorded at once as
      far as it fits. So is one held for the task once a person resolved it (by
      its Retry), or where the app never bills the shortfall (no change can carry
      it, or measured on the worth of the day). An officer is told of the rest
change's card capture kept, nothing parked on its intent, primary invoice
  linked (#3953, INV-PAY-139), or the primary's link save for every captured
  change its recorded cash does not cover (before its gap check) ->
  ADDITIONAL_CAPTURE_RECEIPT PENDING, one per capture (key: the intent), found
  or created under the change's supplementary-invoice anchor lock - unless the
  booking is cancelled or paid by internet banking, or another writer records
  the capture (the primary's payment, the change's own supplementary invoice,
  or one naming or covering it, or a kept-capture invoice). A paying invoice
  that bills less than a capture carrying the first invoice's or the shortfall's
  money leaves the rest to the receipt, queued when that invoice is released: the
  first invoice, then the shortfall's, for at most what was carried (INV-PAY-191,
  ALP-1370). Where the first invoice has money due but none of the payment can be
  shown to be for it -> FAILED share-withheld, an officer told. A replay,
  or the webhook and the confirm route at once, find it (already-released). One
  found SUCCEEDED as recorded-by-supplementary-invoice with no payment linked is
  queued afresh where the recorder now says a receipt is owed (ALP-1328)
late change capture KEPT on a cancelled, invoiced booking (the #3639 task
  DISMISSED; #4324, INV-PAY-144) -> the keep's one decision, under the task row
  then the change's anchor lock (the repair tool's QUEUE_KEPT_LATE_CAPTURE_RECORD
  runs the same), after finding the capture's receipt or kept invoice:
    a change invoice naming the capture, paid or awaiting release -> the
      late-success release, after commit; if an unpaid change invoice remains,
      enqueue its receipt under the same anchor (never fall back to the primary
      after a refused release)
    a #3980 gap invoice billing it (one of its anchors, in Xero or on its
      way, never voided), or the primary billing it (settled against it, or
      no supplementary invoice, and the change did not race the primary's
      create), or a live supplementary invoice billing this capture (unpaid,
      or recording it) ->
      ADDITIONAL_CAPTURE_RECEIPT PENDING (task re-read
      DISMISSED under the lock); a replayed release finds it (already-released)
    nothing billing it (every supplementary invoice withdrawn, the live one
      recording another capture, or raced past the primary with no gap
      invoice billing it) ->
      KEPT_LATE_CAPTURE_INVOICE PENDING, less what another writer records
      (readCaptureRecorder); nothing where another records all of it
    released credit (no change) on a booking invoice the cancel's clearing
      note took to nothing owed (#4380) -> KEPT_LATE_CAPTURE_INVOICE PENDING,
      as above
    no change readable (even where an unpaid invoice names the capture) ->
      nothing; the repair tool names it
  approval after a reopen, under the task row then the anchor: a receipt that
    stored no decision (PENDING, FAILED) -> CANCELLED, code
    KEPT_LATE_CAPTURE_WITHDRAWN; one that stored it is left to send
  supplementary enqueue for the change (or naming the capture), under its
    anchor lock: raised unpaid where a capture of it has a receipt linked,
    RUNNING or carrying a stored decision
  gap check: pays the gap invoice only from cash no receipt row claims and no
    supplementary invoice records, never the credit-release sweep's share
    (#4494), and names the captures it took, with the cents, and the edits it
    bills on its payload (coveredPaymentIntentIds, coveredCaptureCents,
    billedChangeIds)
  gap invoice send (outbox), officer Retry or PARTIAL repair, where what it
    takes of a capture plus the credit-release sweep's share (the larger of
    the ledger's and its CREDIT_RELEASE_PAYMENT links') exceeds the gross
    capture, or the sweep holds a capture it takes from (#4494) -> no
    payment recorded, an officer alerted; the payload is stored unpaid before
    any Xero call (the repair: under its claim, then closed with the reason),
    naming no capture only where its payment provably never reached Xero,
    else still naming its captures
  credit-release sweep beside such a gap invoice (#4494): one whose payment
    may be in Xero (SUCCEEDED, PARTIAL, resolved, a Xero id, response or
    link, a stale-RUNNING reset, an invoice body its send stored) -> held, an
    officer alerted; one that cannot have paid yet and can still send (it
    can run again - PENDING, RUNNING, WAITING_PAYMENT, or FAILED or PARTIAL
    and replayable, unresolved - queued within 7 days) -> waiting, no alert;
    otherwise -> held, an officer alerted daily, naming the row: retry it or
    wait if it can still run, else record the payment by hand
  receipt worker:
    a LIVE invoice create for the booking, or (under the booking's anchor
      lock) a LIVE receipt for it stamped ADDITIONAL_CAPTURE_RECEIPT_PLANNING
      -> busy -> back to PENDING (code ADDITIONAL_CAPTURE_RECEIPT_WAITING),
      left out of the scan for a minute; otherwise its own row is stamped
      PLANNING under that lock and it goes on
    payment already linked -> SUCCEEDED, no Xero call
    another writer records the capture -> SUCCEEDED (stood down)
    capture no longer kept, booking cancelled (save a capture its approval
      task kept, #4324) or paid by internet banking -> CANCELLED
    its target - the gap invoice for its change, or the change's own invoice
      raised unpaid - PENDING, RUNNING or WAITING_PAYMENT -> busy -> back to
      PENDING (no failure)
    no room on the primary and no gap invoice -> #3980's re-check:
      gap queued -> busy -> back to PENDING; a review task -> refused
    room on that target, else the primary (the capture less any part another
      writer recorded) -> decision stored under the change's anchor lock (the
      change from its stamp or a review charge's reason, else the booking's)
      after who records it is read again there (a kept capture's task no
      longer DISMISSED -> CANCELLED, stood down; another recorder by now ->
      SUCCEEDED, stood down; the target moved -> busy; no change known and a
      paid invoice on the booking naming no capture, or a pre-#3641 change
      invoice's payment linked in Xero -> refused) ->
      Xero payment (or an earlier run's, found by
      reference) -> SUCCEEDED, ADDITIONAL_CAPTURE_PAYMENT link; cash left over
      -> officer alerted; a refund note named another invoice -> flagged; a
      kept capture's refunds credited back and a waiting paid-another-way
      note queued (#4324)
    on a cancelled booking: no #3980 re-check - nothing new is billed there
    not captured, Xero unreadable, nothing due, gap invoice not in Xero, the
      invoice's own payment still owed, a retry's room gone, or a stored
      decision another document now records with no payment of its own in
      Xero under the reference (one there is linked, officer told) -> FAILED, code
      ADDITIONAL_CAPTURE_RECEIPT_REFUSED, officer alerted; Retry re-runs it on
      the same row, any stored decision unchanged
    Xero write error -> FAILED (decision kept); Retry sends the same payment
```

To verify: status strings, stale processing reset, tenant selection, link
cleanup, and exact retry exhaustion alerts. The resolved-in-Xero arm is pinned
by `xero-operation-retry.test.ts` and `xero-booking-repair.test.ts` (#3635).
The claimed-original abandon and Mark failed are pinned by
`xero-operation-retry.test.ts`, `xero-sync.test.ts`,
`xero-operation-queue.test.ts` and `xero-operation-routes.test.ts` (#3462).
The PARTIAL repair's claim is pinned by `xero-operation-retry.test.ts` and,
against real PostgreSQL, `xero-partial-repair-claim.realdb.test.ts` (#4256)
and `xero-modification-note-repair-claim.realdb.test.ts` (#4259).
The shared-row outcome guard is pinned by `xero-sync.test.ts` and, against real
PostgreSQL, `xero-shared-operation-outcome.realdb.test.ts` (#4356).
A change capture's receipt is pinned by `additional-capture-xero-receipt.test.ts`,
`additional-capture-recorder.test.ts` and, against real PostgreSQL,
`additional-capture-receipt.realdb.test.ts` and
`additional-capture-receipt-unattributed.realdb.test.ts` (#3953); a kept change
capture's decision by `late-capture-kept-xero.test.ts`,
`xero-kept-late-capture-ledger.test.ts` and, against real PostgreSQL,
`kept-change-capture-record.realdb.test.ts` (#4324).

### Overpayment-backed credit: the slice and its return (#5204)

A `MemberCreditCashAllocation` slice has no status column. Its state is read
from its cents, its Xero allocation id and its `generation` (`INV-PAY-167`).

| State | Row | Leaves by |
| --- | --- | --- |
| Planned | `heldCents > 0`, no allocation id | the spend allocates the document to the invoice in Xero and stamps the id: **Held** |
| Held | `heldCents > 0`, allocation id set | a restore of applied credit moves some or all cents to returning, in the restoring transaction: **Returning** |
| Returning | `returningCents > 0` | the return removes the allocation in Xero, allocates again what the club keeps, clears the returning cents and adds one to `generation`: **Held** (cents kept) or **Returned** |
| Returned | both zero, no allocation id | a later spend of the same lot on the same booking plans the slice again under the new generation |

A slice with cents returning is never spent: the spend leaves it to the return.

The return is an outbox operation (`ALLOCATION` / `DELETE`, queue type
`APPLIED_CREDIT_CASH_RETURN`), one per restored credit row.

| From | To | When |
| --- | --- | --- |
| PENDING | RUNNING | the outbox claims it |
| RUNNING | PENDING | another applied-credit operation, or a card booking's invoice operation, is RUNNING on the payment; Xero still lists a removed allocation; the slice changed mid-run |
| RUNNING | SUCCEEDED | every slice the restore took cents from is cleared |
| RUNNING | FAILED | Xero refused (`CASH_CREDIT_RETURN_PERIOD_LOCKED`, `CASH_CREDIT_RETURN_REFUSED`); no automatic retry (`INV-PAY-168`). Or Xero no longer returns the document, so nothing can be confirmed returned |
| FAILED | PENDING | an officer retries it from Xero operations |

While a return on a payment is PENDING or RUNNING, a modification credit note
on that payment goes back to PENDING; while one is FAILED or PARTIAL, the note
fails as held with the return's reason. Pinned by
`xero-cash-credit-allocation.test.ts`, `xero-modification-credit-notes.test.ts`
and, against real PostgreSQL, `xero-cash-credit-allocation.realdb.test.ts`.

### GST-override pause (#5208)

New primary invoices, supplementary invoices and edit credit notes (#5473)
carry the journal's GST on each line while the overrides are ON. A row names
the document's kind (`documentRole`; null on a row from before #5473, read as
the primary invoice), and any open row pauses all three. The state is derived, never stored as a flag: the overrides are PAUSED
while any `XeroTaxOverrideMismatch` row has `clearedAt IS NULL`.

```mermaid
stateDiagram-v2
    [*] --> Open: Xero returns other line tax than was sent (create or update)
    Open --> Cleared: finance editor ticks, writes a note, resumes
    Cleared --> [*]
```

- **Open.** `recordXeroTaxOverrideMismatch` inserts one row per sync operation
  (unique on `xeroSyncOperationId`; a second record is a no-op) with its audit
  row, in one short transaction outside any provider call. The sync operation's
  outcome does not change.
- **Cleared.** `clearXeroTaxOverridePause` claims the listed rows with
  `updateMany ... WHERE id IN (...) AND clearedAt IS NULL`, setting `clearedAt`,
  `clearedByMemberId` and `clearNote`; a lost claim writes no audit row. A
  cleared row never reopens.
- The pause is read outside any transaction when each outbox run builds a
  document's lines (`INV-LOCK-004`); a run already past that read still sends
  with overrides. Clearing re-sends nothing.
- A create Xero may have answered with an earlier attempt's document records
  no row. For a primary invoice that is any earlier attempt under the key that
  stored other line tax. For a supplementary invoice or an edit credit note it
  is one that billed the same total, sent other line tax, is not proved
  refused, and whose lines and tax the reply holds (`readEarlierXeroAttempts`,
  `earlierAttemptsExplainingReply`): a lost reply or an attempt still in
  flight counts, a validation refusal or a 429 does not and the resend is
  compared as a first send.

Pinned by `xero-tax-override-safeguard.test.ts`, `xero-booking-invoice.test.ts`,
`xero-supplementary-invoices.test.ts`, `xero-refund-method-documents.test.ts`
and, against real PostgreSQL, `xero-tax-override-safeguard.realdb.test.ts` and
`xero-slice-document-journal-tax.realdb.test.ts`.

## Cron And Recovery Lifecycle

```text
cron request authenticated by CRON_SECRET -> task allowlist/module gate
task records run/claim -> processes due rows
success -> durable state updated
failure -> run/failure visible and retryable where business-critical
```

To verify: which cron jobs record `CronJobRun`, exact statuses, stale queue
health thresholds, and skipped-module reporting.

### Settlement figure alert recovery (#4446)

```text
committed settlement marker, alertSentAt null -> after-commit send
send throws or reaches nobody -> alertUndeliveredCount + 1, marker stays pending
existing Xero inbound cron -> pending marker older than ten minutes -> same sender
cooldown claim lost -> no send; claim won -> re-read sent/count before sending
send succeeds -> alertSentAt set; send fails three times -> Stuck States, no more sends
```

The counter is optional in the existing JSON snapshot (old markers read as zero).
The marker retries a send nobody received; its rows lose their body first, so
the email retry cron cannot send extra copies outside its cap. A copy one
recipient lost while another got it counts as sent here and is replayed by the
email retry cron instead (#4669, Email Retry Lifecycle).
Failure counts use a conditional snapshot write so a late failed sender cannot
erase another sender's sent stamp. No schema migration, money transition or
additional lock is involved. As before,
a crash after a send but before its sent stamp can repeat that alert when the
ten-minute cooldown expires; the retry is at least once.

### Once-ever admin alert claim (#5255)

```text
no claim -> claimed, awaiting send (awaitingSendSince = the claim's stamp)
awaiting send -> first email row written -> kept, for good (mark cleared in the row's transaction)
awaiting send -> send reached nobody -> deferred a day -> no claim
awaiting send -> send threw, or recorded no email -> given back -> no claim
awaiting send, 15 minutes on -> once-ever-alert-sweep gives it back -> no claim
no claim -> the caller's next run claims and sends
raised-once alert -> stored owed row -> sweep re-sends while no claim holds it
  -> settled once kept; dropped with an error after 7 days
owed row refused by the database -> spool file (one per key) -> sweep renames
  it to a claim, writes the owed row, deletes the claim -> as a stored owed row
  above; refused for 7 days -> dropped with an error
```

The give-back and the first email row race on the `AlertCooldown` row's lock:
whichever commits first wins, and the loser changes nothing, so the sweep never
makes a second send (`INV-INT-042`). A claim taken before #5255 has no mark and
is never swept. An owed row raised while every database write fails is kept on
disk and written by the sweep's first step, before it sends (#5297,
`INV-INT-046`). An email row a crash leaves `QUEUED` is settled by the
stranded-email sweep (#5298, `INV-INT-043`).

### Shared Xero inbound run authority (#4432)

The scheduled inbound cycle, HTTP cron's inbound/mirror tasks and whole-club
sync-now action take the same dedicated PostgreSQL session advisory claim before
running any tasks. A lost claim reports “A sync is already running” and runs
nothing. No transaction spans the cycle. Success or failure closes the session;
process/connection death also releases its claim, so there is no persisted
RUNNING state to reap and no lease expiry that admits a live second holder.
Connection loss fails the runner at its next task boundary and at completion.
Individual tasks retain the recorded SUCCESS/FAILURE/SKIPPED lifecycle above.
See [the claim and its ordering](CONCURRENCY_AND_LOCKING.md#xero-inbound-cycle-run-claim-4432).

### Xero cron run status: SKIPPED means no work (#4375)

```text
module off / Xero not connected / membership refresh env off -> skipped: true -> SKIPPED
credit-sync pass already ran this interval (skipped: true)                     -> SKIPPED
credit-note mirror with nothing to read (skipped: true)                        -> SKIPPED
batch worked, some rows passed over (skipped: <count>)                        -> SUCCESS
outbox rows refused before any call (cooldownDeferred > 0)                    -> SUCCESS + warning
outbox rows holding no request it can send (unclaimableRequest > 0, #5228)    -> SUCCESS + warning
outbox or replay rows failed (failed > 0)                                     -> SUCCESS + warning
heal or void follow-up with a failed note                                      -> FAILURE
```

A queue task's numeric `skipped` count is rows it passed over after working its
batch: a lost claim, a row resolved in Xero or marked not replayable, a note
waiting for another note. That run succeeded, so cron health stays green. A row
the outage cooldown, the daily limit or the environment check refused before any
call is counted there too, but it means Xero is unusable: the outbox counts it
as `cooldownDeferred` and the run carries a `warning`, shown amber. A failed
row warns the same way and points at Xero Operations. To verify:
`xero-cron-runner.test.ts`, `xero-outbox-fail-fast.test.ts`.

### Alpine Central Server version pause (triyder/AlpineClubBookingsNZ#49)

```text
alpine-server-other-lodges-sync (03:00) -> module on -> base URL set
  -> checkServerVersion (one GET /api/v1/version; records the answer)
     -> no key          -> SKIPPED central-server-not-configured
     -> mismatch        -> SKIPPED server-version-mismatch   (before the claim)
     -> could not check -> last answer stands; continues
     -> match/unchecked -> item enabled? -> claim -> upload -> download -> SUCCESS
                                                                  -> download stopped (connection-changed | superseded)
                                                                     -> SKIPPED stopped; the next pass repeats it
club-post-mirror-sync / push webhook -> key set -> checkServerVersion
     -> mismatch -> skipped server-version-mismatch          (before commsSyncStartedAt)
club-post-share-retry -> isServerSyncPaused (stored answer, no call)
     -> paused -> shares and withdrawals left pending, no attempt counted
```

The pause is computed, never stored (`INV-INT-027`): the row holds only the
server's last answer, so the first run after either side is upgraded records a
matching answer and resumes with no manual step. A SKIPPED run with reason
`server-version-mismatch` is therefore the expected state while the two sides
differ, not a failure to recover from; the setup page shows both numbers.

A download that stops before recording its cursor (#4262 review: the
connection was replaced while it ran, or another download recorded first) ends
the pass as `status: "stopped"` with that reason, recorded SKIPPED
(`alpineServerSyncRunStatus`). That bends the #4375 rule above, where SKIPPED
means no work: a stopped pass may already have uploaded rows and merged some
lodges before it stopped. It is SKIPPED rather than SUCCESS because its cursor
and owned list were not recorded, so the pass is not complete and the next one
repeats the download; the run's summary keeps the reason.

### A recovery failure no retry fixes (#4081)

A failed attempt normally backs off and retries; a refusal the next attempt
would meet again does not:

```text
PROCESSING -> attempt throws
  ordinary failure            -> FAILED, nextRetryAt set (retry), no alert until attempts run out
  attempts spent              -> FAILED terminal + one officer alert
  CREATE_ADDITIONAL_PAYMENT_INTENT whose ask write found its intent recorded
  for another edit            -> FAILED terminal at once: nextRetryAt null, attempts set
                                 to the ceiling, the cause on lastError + one officer alert
  card refund whose slice's reservation the journal refused (#4516, M4c)
                              -> FAILED terminal at once, the same way; Stripe was not
                                 asked for that slice; settled by "Paid another way"
  card refund on a capture an OPEN or LOST Stripe dispute holds (#4911, INV-PAY-154)
                              -> FAILED terminal at once, the same way; Stripe was not
                                 asked; the cause names the dispute for the treasurer
```

Every terminal row sits at the attempt ceiling, so the claim, the health check
and the stuck-state page's "Exhausted recovery operations" read it as dead; the
debt stays on the row (`INV-PAY-092`, `INV-MOD-060`). To verify:
`payment-recovery.test.ts` and `additional-ask-reduction.realdb.test.ts`
("#4081").

### Recovery close under the attempt's claim (#4675)

The runner's close (`completePaymentRecoveryOperation`) takes a recovery row
only while it is still the attempt's own. Not every writer is fenced so: the
organiser child refund executor closes its own row off SUCCEEDED alone, and the
worker's superseded hand-off re-takes its row without an attempt fence.

```text
claim (PENDING|FAILED -> PROCESSING, attempts + 1, processingStartedAt now)
  -> hold re-stamps processingStartedAt (claim-fenced); the attempt keeps the new claim
  -> close: PROCESSING + this attempt's attempts + its claim time -> SUCCEEDED
       stalled past the reaper (FAILED, claim time cleared)  -> close matches nothing
       reclaimed since (attempts moved on)                  -> close matches nothing
  lost close -> the close writes and sends nothing; the row stays with its holder or waits for a claim
webhook close of a cancelled superseded intent (no claim) -> any status but SUCCEEDED
```

A superseded-payment refund's notice does not hang off the close (#4690). The
member's email, the admin alert, the audit row and the booking event are each
keyed on the recovery row (`supersededRefundReportKeys`; the email's
`EmailLog` row), and the report runs before the close, so it goes out once
whichever attempt sends it:

Each attempt sizes its refund on the ledger only after the resend preflight
(`INV-PAY-145`) has recorded every refund Stripe lists on the charge (#4699).
Another door's refund listed but not yet recorded comes off the ask, so an
attempt without a stored plan never asks Stripe for more than the charge still
holds (a stored plan's slices are sent as written, #4103); one that leaves
nothing, or the row's own refund an earlier attempt made, takes the
nothing-outstanding branch below on that same attempt. #4858: one that leaves
something to ask, made by another door since the row was raised, holds the row
instead (the `INV-PAY-145` hold: dead, alerted and
audited, nothing sent). Sized on it, the row would ask for the rest; were that
refund to fail later while the row was open, its own failed-later row and this
row, re-sized, would both pay it.

```text
attempt makes and records the refund -> report (once per row) -> close
  close lost (reaped, reclaimed) -> the notice is already out; nothing more
claim reads nothing outstanding, after its preflight records Stripe's list
  report marked sent                                   -> close
  a refund on the row's intent carrying exactly its runner's metadata,
    recorded as made in the ledger                     -> report, then close
  none (another door's refund), or not recorded as made -> close, no notice
report not settled (email not recorded, no alert copy delivered or queued
  and neither the club switched the alert off nor a non-live copy held it
  back) -> throws; row retried
alert claim held, no sent marker: younger than the stale threshold
  -> the row waits (attempt handed back: never terminal, no officer alert);
  older -> the dead attempt's claim is given back and the alert sent
    (a sibling re-claims it first -> the row waits)
```

The admin alert's claim, give-back and takeover are the shared once-ever
sequence (`sendAdminAlertOnceEverWithTakeover`), the one the unrecognised
Stripe payment alert uses (`INV-INT-032`). A report not settled says in its
error, which officers read if no retry is left, that the member may not have
been told.

Stated limits:

- The price of refusing a close the attempt no longer owns: a final attempt
  the reaper ended for good (FAILED at the attempt ceiling, officers alerted)
  stays FAILED even when its work then completed; the owed readers count
  recorded refunds, so a refund it made reads as paid, not owed. A
  superseded-payment refund it made is still announced by that attempt, if its
  report settles in that attempt: the reaper cleared its claim, so a report
  that does not settle there fails nothing and nothing retries it.
- The admin alert can be sent twice; the member's email cannot. An attempt
  that dies, stalls 30 minutes or more, or fails to write the sent marker,
  between its admin alert and the marker, has the alert sent again by a
  takeover after the stale threshold.
- An attempt that dies between the records' claim and their write loses the
  audit row and booking event; the notices still go out.
- A waiting row comes back at the longest backoff (12 hours). Until then the
  open row keeps the superseded capture in `holdsForMember` / `refundInFlight`,
  though the refund is made and recorded.
- The next claim's close now needs a Stripe refund-list read to prove a refund
  the row's own. A Stripe outage, or a list with more than one page, keeps the
  row open and spends its attempts - also for a row another door's refund
  (a cancellation's) brought to nothing outstanding.

The rule is `INV-PAY-120`; the interleavings are in
`docs/CONCURRENCY_AND_LOCKING.md`. To verify:
`credit-release-merge-into-edit.realdb.test.ts` ("#4675"),
`superseded-refund-notice-once.realdb.test.ts` (#4690),
`superseded-additional-refund.test.ts`,
`payment-recovery.test.ts`, `credit-release-ask.test.ts` and
`payment-recovery-completion-fence-census.test.ts`.

### Edit review-charge recovery row (#3402)

One booking edit's review charge has ONE payment-recovery row. Unlike other
recovery rows, a finished one can be reopened, because a later share of the
same edit can still defer to it:

```text
PENDING -> PROCESSING (worker claim) -> SUCCEEDED (replay raised everything owed)
SUCCEEDED -> PENDING   (a later share deferred, or its raise was refused: re-armed, attempts reset)
PROCESSING             (re-arm moves only nextRetryAt; the close is fenced on processingStartedAt
                        and the claimed nextRetryAt, else the row is handed back to PENDING)
terminal FAILED        (never re-armed: the edit belongs to the booking-vs-Xero repair pass, INV-PAY-057)
```

The rule and its stated limits are `INV-PAY-112`; the interleavings are in
`docs/CONCURRENCY_AND_LOCKING.md`. To verify:
`edit-financial-review-charge-raise-claim.realdb.test.ts` and
`payment-recovery.test.ts` ("#3402").

### Card refund recovery row: dead, then paid another way (#3372)

A card refund the club decided to make and Stripe has not yet paid is a
`REFUND_BOOKING_MODIFICATION` or `REFUND_SUPERSEDED_PAYMENT` recovery row. Until
it closes it counts in "Refunds owed" and comes off Net Collected (owner, 7 Oct
2026), at its unsent slices: a recorded refund counts toward a slice only if it
is on that slice's transaction, is exactly the slice's amount, and falls
inside the row's window - made by Stripe no earlier than the row was raised
(floored to its second) and, once the row is closed, no later than its
`succeededAt` (`openCardRefundOwedByOperation`; one clock at both ends since
#3924 round 7). So a refund Stripe made before a close and
the app recorded after it stays the closed row's; after a "Paid another way"
close it is money paid twice, listed on the stuck-states page.

```text
PENDING -> PROCESSING (worker claim, attempts < MAX) -> SUCCEEDED (Stripe refunded every slice)
PROCESSING -> FAILED  (attempts left: retried at nextRetryAt)
PROCESSING -> FAILED  (Stripe answered a slice failed/canceled: re-planned on the attempt
                       held, each refused slice on its next key, then retried; INV-PAY-128)
PROCESSING -> FAILED  (charge-backed preflight finds a counted outside-app refund
                       on a planned charge since this debt arose: DEAD immediately,
                       no retry, audited and alerted; no slice sent; INV-PAY-145)
PROCESSING -> FAILED  (#4858: a superseded refund with no stored plan, still owing,
                       that the owed figure credits with a refund its own request
                       did not make - another door's since it was raised: the
                       same hold, nothing sent; INV-PAY-145)
PROCESSING -> FAILED  (attempts spent: DEAD, alerted once; still owed)
(none) -> PENDING     (a booking edit's own-card refund: written with its frozen
                       plan in the edit's transaction, before the attempt; the
                       edit closes it SUCCEEDED once Stripe made it; #4992)
(none) -> PENDING     (a refund Stripe accepted, then failed: a new row per
                       Stripe refund, card_refund_failed_later_<refund>, under
                       the Payment row lock; INV-PAY-128)
(none) -> DEAD        (that row's own retry failed later too, or Stripe
                       created the refund before the cutoff migration and no
                       open row counts it, or (#4210, INV-PAY-142) a row that
                       may have made it was closed "Paid another way":
                       raised PENDING with its attempts spent, never
                       claimed, never in flight)
PENDING|FAILED -> same (an open, claimed row that counted the refund is
                       re-planned instead: the slice on its next key,
                       recording the failure in failedRefundIds; compare-and-set
                       on the plan, status, attempts and nextRetryAt read)
DEAD -> SUCCEEDED     ("Paid another way": finance:edit, lock(1), then the
                       Payment row; refused (409) when the owed figure moved,
                       or (#4492) a failed-later row is on the payment
                       (not one that is closed, for a row stopped only to ask
                       that its payment is or was too short to send, ALP-1242), a
                       plan-less superseded row's sizing refund has not gone
                       back to the card, or that row's charge was already
                       returned by a superseded card-send with less left than
                       it still owes; then a status-guarded claim on
                       PENDING|FAILED with attempts >= MAX; lastError is the
                       paid-another-way marker, nextRetryAt null, succeededAt
                       now; the amount - all of what is still owed, or part
                       of it, as the treasurer chooses - is recorded
                       on the payment with applyLocalRefundAllocation; a
                       COMPLETED hand-back task and its BANK_REFUND line record
                       it; audited under `payment`; #4516: R14 posts and the
                       row's reservations close without a refund)
(none) -> DEAD        (#4516, owner 2 Nov 2026: a part close the treasurer says
                       is "still owed" carries the rest to a row of its own,
                       card_refund_still_owed_<task>, born dead (PENDING, attempts spent); a later close
                       settles it. "The club keeps it" raises none)
DEAD -> SUCCEEDED     (#4368 "Nothing left owed": finance:edit, lock(1), then the
                       Payment row; refused (409) unless what is owed reads $0,
                       nothing of its own is unsent, and the Stripe refunds the
                       attribution gives it are the ones the treasurer saw; the same status-guarded claim, on the plan
                       read; lastError is the nothing-left-owed marker; no
                       money, journal, Stripe or Xero change; audited under
                       `payment`; INV-PAY-149)
DEAD -> PENDING       (#4368 "Try the card again": finance:edit, lock(1), then the
                       Payment row; refused (409) where the app cannot show a
                       re-send would not pay twice (tryCardAgainRefusal: any
                       failed-later row on the payment, a may-have-refunded
                       failure, unmarked slices not adding up to what is
                       owed; or an unmatched refund of the same kind Stripe
                       lists) or the owed figure or plan moved; the same status-guarded claim, on the plan read;
                       rearmedPaymentRecoveryOperationData - attempts 0, due
                       now; the runner's INV-PAY-145 preflight runs before any
                       send; audited under `payment`; INV-PAY-149)
DEAD -> SUCCEEDED     (#5268 developer repair, procedure B
                       (`pnpm run card-refund:dead-row-repair`, dry run unless
                       --apply): lock(1), then the Payment row; refused unless
                       nothing is owed, no Stripe refund is matched to the row,
                       Stripe's refunds on every card charge of the payment are
                       the app's, and the booking's Xero dry run finds nothing
                       to fix; the same status-guarded claim; lastError is the
                       developer-repair marker; where the row's debt is live
                       in the member-money journal, what it still had to send
                       leaves that debt (part withdrawal, no cash); no money,
                       Stripe or Xero change; audited under `payment`;
                       INV-PAY-169)
DEAD -> DEAD          (#5268 developer repair, procedure A: a superseded
                       refund's amountCents, and a stored plan's one unsent
                       slice on its charge, lowered to what its charge holds,
                       where the rest already went back to the card on that
                       charge (its payment holding no less); gap refunds
                       another row owns need --acknowledge-other-refunds
                       <cents> equal to that share; the same locks and claim,
                       also on the amount read; status and attempts unchanged,
                       so "Paid another way" then closes it; the same amount
                       leaves the row's live journal debt; no money, Stripe or
                       Xero change; audited under `payment`; INV-PAY-169)
PENDING|FAILED -> same (#5535 automatic dashboard answer: one Stripe refund made
                       outside the app matches exactly one unmarked slice; the
                       slice is marked with that refund id under the Payment
                       row, compare-and-set on status, attempts and the plan
                       read; status unchanged. Never a PROCESSING row, never a
                       slice re-sending a failed refund: those stay a question
                       that holds the row; never a refund marked on another
                       row, closed or open; the member-money journal's answer
                       posts in the same transaction, as it does for an
                       officer's answer; the officers' alert is stored there as
                       owed and sent after the commit, once the webhook has
                       queued its Xero note, or by the payments cron's sweep
                       for a match the runner makes; INV-PAY-176)
FAILED -> PENDING     (ALP-1203 officer answer, goodwill or part repaid, on every
                       row held on that refund: finance:edit, recent sign-in,
                       Stripe listed first, then lock(1) and the Payment row.
                       Goodwill: the row as it stood, due now. Part repaid: the
                       slice is cut (cutFrom) and the rest is due 30 minutes
                       after the runner last had the row, or now. Attempts
                       reset, through the re-arm "Try the card again" uses; the
                       runner is started after the commit. Refused (409) while
                       PROCESSING, once closed, for a slice re-sending a failed
                       refund, for a refund marked on another row, or when the
                       owed figure or what would be sent moved; INV-PAY-190)
PENDING|FAILED -> SUCCEEDED (ALP-1203, also a balance carried by Undo or a bank
                       payment, where hand-made refunds paid
                       all of the row: its slices are marked, nothing is sent;
                       INV-PAY-190)
FAILED -> same        (ALP-1203, the same answer: another refund the row is held on
                       has no answer yet, or an unanswered one may still have paid
                       it, or the app's own whole refund went through after all, or
                       "Try the card again" would refuse the row. The answer
                       stands and nothing is sent; INV-PAY-190)
PENDING|FAILED -> same (ALP-1203, the debt the officer named, not held on that
                       refund: its slice is marked and the row left as it is.
                       A row the runner still tries takes only an exact amount;
                       INV-PAY-190)
PENDING|FAILED -> same (#5535 officer undo of an answer: the mark is cleared, or
                       replaced by another refund that also paid the debt,
                       compare-and-set as above, and the journal's answer is
                       reversed once; refused (409) while PROCESSING, and where
                       the row would then owe $0.00 with no later refund to
                       close on, so be on no list. "It paid none of them"
                       is refused for that last reason too. So is an undo where
                       marking that other refund here would leave a third,
                       already paid debt reading as owed. Works on an
                       automatic match and on an officer's own answer. A
                       slice the answer cut is put back whole, and refused once
                       its rest was sent or may have been; INV-PAY-176,
                       INV-PAY-190)
SUCCEEDED -> same     (#5535 officer undo of an answer after its row closed: the
                       row stays closed, whichever way it closed; its slice
                       gives up the mark and is marked owedAgain, under the same
                       locks and compare-and-set on the plan. Refused (409)
                       where the payment would not then owe exactly that slice
                       more: everything it took has gone back, other debts
                       (a late capture's reserved refund too) take what it
                       still holds, another refund paid the slice too (one recorded
                       after the row it fits had closed counts as free), or a
                       refund Stripe failed later is on the payment, so no
                       officer could close the new row; INV-PAY-176)
(none) -> DEAD        (#5535, the same undo: the slice's debt is raised again on
                       card_refund_still_owed_answer-<answer>, born dead
                       (PENDING, attempts spent), so nothing sends it; an
                       officer closes it with Paid another way, or, while it is
                       still for the whole amount, records as paying it this
                       refund after all, or another made since the debt was
                       first raised (owedSince); INV-PAY-176)
PENDING|FAILED -> same (#5535 a refund the closed row sent, its reply lost, is
                       first recorded after that undo: the open row the debt
                       moved to is marked with it, compare-and-set: by its
                       slice key, or with none by its metadata where that can
                       only mean this debt; an officer closes it with Nothing
                       left owed. A row closed "Paid another way" is marked
                       too, which lists it as paid twice, unless the refund
                       counts on another debt. A refund that another debt
                       closed on is marked nowhere.
                       If it fails instead, nothing is raised while a row the
                       debt moved to is open or was settled on the card; one
                       closed "Paid another way", or two debts that could each
                       have sent it, raises a row held for a person. Where it
                       had counted on another debt, that one is owed again: by
                       itself if open, on a row raised for it if closed on it,
                       and the officers are told either way;
                       INV-PAY-176)
PENDING|FAILED -> same (#5535 an answered refund Stripe counted, failing later:
                       the answer is undone and the mark kept; the failed-later
                       writer re-plans that slice on its next key. On a row an
                       Undo raised, an own refund that had paid the debt before
                       it moved is marked there instead, and nothing is owed. A
                       debt already closed stays closed, and the failure is owed on
                       card_refund_failed_later_<refund>, made by that debt:
                       held if it was closed "Paid another way"; INV-PAY-142)
(none)                (#5535 one of two refunds of one debt failing later while
                       the one the debt closed on counts, or while a row already owes it:
                       no row changes and none is raised, only an audit row,
                       except on a held row (below).
                       But the open row that alone can have sent it is
                       re-planned on its next key, and owes nothing where
                       another refund answered that debt and still pays it. One
                       that had counted it owes that again by itself, and the
                       officers are told of both;
                       INV-PAY-185)
(none) -> PENDING     (#5535 the same, where the app cannot tell what is still
                       owed: card_refund_failed_later_<refund> is raised with
                       its attempts spent, never sent, and the officers are
                       told (raised-may-be-paid). An open row it had counted on
                       has its slice marked with it and is not re-planned;
                       INV-PAY-185)
FAILED -> same        (#5535 an open row with its attempts spent that had counted
                       on it, where another refund now pays the freed slice: the
                       slice is re-planned, nothing is sent, and the officers are
                       told the debt may be paid (re-planned-may-be-paid);
                       INV-PAY-185)
FAILED -> same        (#5535 a row held for a person that still owes, when a
                       refund it was held for fails too: only its lastError
                       changes, and the slice's next key where the row had
                       counted that refund itself. It is never re-armed, and the
                       officers are told
                       (owed-on-held-row); INV-PAY-185)
(none)                (#5535 a refund recorded as paying none, or whose match
                       was undone, failing later: no row changes and none is
                       raised. The officers are emailed once
                       (not-resent-answered); a debt it was once matched to
                       stays on its own row; INV-PAY-176)
PENDING|FAILED -> same (#5535 Stripe canceling an answered refund: the answer is
                       undone and the mark cleared, guarded on status alone;
                       left when another row already owes that failure, and on
                       a PROCESSING row; INV-PAY-176)
(none) -> DEAD        (ALP-1203, a hand-made refund an officer said repaid a debt,
                       failing later once counted: what it repaid is owed again
                       once, on card_refund_failed_later_<refund>, born dead, so
                       nothing sends it. A rest the app sent stays sent. Where an
                       officer named another refund for the same closed row, that
                       one takes over the mark for what it has left. Then so
                       does any refund an officer named a debt for that has
                       cents no other debt needs, open rows too, but not one
                       PROCESSING. Only the difference is raised, and no row
                       at $0.00. For an automatic match the same money
                       pays first, and the app sends the difference. Goodwill:
                       nothing is raised. While the row still waits for another
                       answer, the row itself owes that difference and its
                       words say so; INV-PAY-190)
(none) -> DEAD        (ALP-1286, a hand-made refund a "Paid another way" close
                       had counted on (countedAtClose, or by its amount where
                       the close named none) failing later: what the bank left
                       to it is owed again once, on the same
                       card_refund_failed_later_<refund>, born dead, whether or
                       not an officer has said what it was for. With it goes
                       what an officer's answer names, each debt once. Off it
                       comes what pays that part now: a refund an officer named
                       the row for, or the app's own recorded since the close.
                       No row at $0.00. Where the app's own is first recorded
                       after this row is raised, the row stays, for a check, and
                       that one failing too raises no second. How much: the
                       closed row's cents less the bank's, the refunds that
                       still pay it and the rows raised for it
                       (shortSinceBankClose), as two equal parts cannot be told
                       apart. The app's own late refund failing owes by that
                       sum too (shortOnceFailed); INV-PAY-190)
(none) -> DEAD        (ALP-1347, any hand-made refund failing later: once every
                       refund in the delivery is decided as above, whatever of it the open rows do
                       not owe more of is owed for each closed card refund
                       still short of it, oldest first, and never more than
                       the refund was (shortOfClosedRows). It goes on the same
                       card_refund_failed_later_<refund>: added to the row just
                       raised, by a guarded write, or on a new one in place of
                       not-resent. A row the app would have sent becomes dead.
                       A bank-closed card refund is asked what it is short of
                       now, less what a refund an officer named for another one
                       has over; any other, only what this failure took from
                       it. Of refunds that fail in one delivery each is asked
                       alone first, then what they took between them, and what
                       an open row owes again comes off once. A refund that
                       stands still pays the row whose close counted it, though
                       an officer says it paid none. Each slice names its debt,
                       so other card refunds keep their buttons.
                       Audited as failed-later-owed; INV-PAY-190)
PENDING -> FAILED     (#5535 undo of an answer on a re-armed row (attempts 0):
                       markPaymentRecoveryOperationFailed, terminal, so the
                       re-send hold is back; the exhaustion email is sent after
                       the commit; INV-PAY-176)
```

The three settlements of a dead row - "Paid another way", "Nothing left
owed" and "Try the card again" - claim it on one guard (dead, on the plan
read) under the same `lock(1)` and Payment row, and each moves it off that
guard, so whichever commits first wins and the others write nothing: a closed
row is never re-armed, and a re-armed row is offered no close until its
retries are spent again (#4368, #4492). The developer repair (#5268) takes the
same lock and the same guard, so it loses to, or shuts out, any of the three
in the same way.

"Nothing left owed" also marks each planned slice with the refund that fills it
(`madeRefundId`, #5535, `INV-PAY-147`). If that refund fails later, the row
raised for it records the marked row as its maker. A row closed "Paid another
way" before the app first recorded the refund, and marked since only so officers
see it paid back twice, is not its maker (`recordedAfterClose`): the failure
follows the debt instead. Limit: a slice re-sent for a
refund Stripe failed stays unmarked, because the mark would make that failure's
Xero note cover this refund (#4312). Should the refund it closed on then fail
too, one the app made is owed again on a row of its own, but its maker is read
from the refund's metadata; one made in the Stripe dashboard is alerted and
audited, and owed on no row (`not-resent`, `INV-PAY-128`).

Only a mark stops a dashboard refund being recorded against a second debt. Two
closes leave none: that re-sent slice's, and any an older release made. The
refund either row closed on can then be used again: matched to, or recorded by an
officer against, another open debt of the same cents, which then reads as paid.
Closing that gap is a follow-up task.

Before a keyed slice is sent, the journal reserves its debt (`refundPaymentTransactions`,
#4516). A refused reservation sends nothing. The runner, refused for a broken
cap, stops the row as above; an inline send refused because a dashboard refund
paid the slice leaves it `PENDING`, and the runner, with nothing else owed,
closes it `SUCCEEDED` without sending (#5535). A reservation the re-plan's next
key supersedes is released with its funding.

Before an ordinary charge-backed recovery sends any unmarked slice, its
preflight reads Stripe once per involved intent, outside every transaction
(`INV-PAY-145`). It records the returned charge refunds through the canonical
writer and queues their existing accounting corrections. A booking-modification
recovery without a stored plan re-reads the payment after this recording before
sizing and freezing its slices (#4713); no remaining balance completes without
sending a refund. A newly refundable card charge missing from that preflight
retries before freezing or sending, so the next attempt checks its refunds too.
Stored plans retain their original slices. Exact `refundSliceKey`
evidence marks an unmarked stored-plan slice with its refund, compare-and-set
on the plan and the runner's `PROCESSING` claim (`INV-PAY-147`); a lost guard
sends nothing. The claim is read again before the plan is handed over, mark or
no mark, so a run whose row was closed while it stalled sends nothing (#5535).
Both runners send only the returned plan's unmarked slices,
including after Stripe forgets the key; a wholly marked row completes. When a
debt moved to a new key because the refund that answered it failed later, or to
a row of its own by an Undo or a part close, a refund the app made under an
earlier key, its reply lost, never marks the slice: it may have been counted
toward another debt since, so it stops the whole row for an officer (#5535). So does one under the present key that another row has
already used. A counted outside-app refund
without a matching slice key since the debt's creation second stops the whole
row for an officer; there is no amount matching, no adoption of such a refund
and no debt close. The payment's other captured charges are read the same way,
and last of all the payment's debts are taken together: where refunds that have
gone out come to more than the other debts they were for, and what is left over
falls on this row, it stops for an officer too (ALP-1129, `INV-PAY-186`). So it does
for a refund made by hand in Stripe that fits no debt and that nobody has explained
(ALP-1242): the row goes `PROCESSING -> FAILED` with its attempts spent and an open
question about that refund, in one write, and leaves `FAILED` by the officer's answer
(`FAILED -> PENDING` or `SUCCEEDED`, `INV-PAY-190`), with no time limit. Refunds Stripe
made before that release was installed do not count, nor, for a cancellation's own
refund, one recorded before the cancellation. A held
row keeps the names of the refunds it was held on when "Paid another way" closes
it, so what they paid of it holds no later debt. The hold and its reason are
one write, so a worker that stops leaves the row either held or untouched. A charge
the row does not refund that Stripe says does not exist also stops the row at once,
naming that charge. An incomplete page or unavailable evidence fails the attempt
without sending, using normal backoff. Marked slices are not sent or checked. The specialised combined-group
executors retain their own replay protocols.

A refund Stripe answers `failed` or `canceled` on a booking edit, a cancellation
or an approved refund request never closes its row (#4083, #4096, #4102,
`INV-PAY-128`). Stripe answers a repeated key with the original refusal for 24
hours, so whoever reads a refusal moves that slice to a fresh idempotency key
(`refused1`, `refused2`, ...). An edit freezes its plan and writes its row in
its own transaction, before Stripe (#3984, #4992, `INV-PAY-146`); like a
cancellation, it re-plans that pre-persisted row while it is still `PENDING`
with no attempt, and a throw marks the slices made before it, even if the
webhook has since recorded a refund. Since ALP-921 an approved refund request
is pre-persisted the same way: its claim writes the row with its frozen plan,
before Stripe, so the cash cap counts the refund while Stripe has not answered
(`INV-PAY-118`). Every pre-persisted door - the request, the cancellation, the
edit and (ALP-1012) the edit review, the duplicate capture, the capacity race
and the approved late capture - settles its row after the inline attempt in one
shared step (`settlePrePersistedCardRefundRow`, ALP-1006): every slice made closes it on the plan it sent (the approved late capture
only while its row is untouched, leaving a row the runner holds to the runner,
`INV-PAY-130`), each slice marked
with the refund that made it (as the runner's success on their rows marks it,
#5877), so that refund never fills a newer appeal's same-sized slice; a refusal
re-plans it (refused slices on their next key, unanswered ones keep their key,
made ones marked with their refund, `madeRefundId`); a throw marks the slices
made before it and records the error on the still-`PENDING` row; no answer at
all is not a refund made, so the row is left open for the runner. A row that cannot be
written rolls the claim back, so the request stays `PENDING` and Stripe is
never asked. An approval before ALP-921 that could not write its row once
Stripe was asked recorded, on its audit row, what Stripe refused and what got
no answer; the refund-requests screen still reads those (#4117). The runner re-plans only on the attempt it holds (`PROCESSING` under
its own `processingStartedAt`) and then fails it; a slice it made beside a
refusal stays in the plan, marked with its refund, never sent again. A marked
slice is filled in "Refunds owed" by exactly that refund, whenever Stripe made
it, and the row's amount stays the plan's total; the ledger census's in-flight
refund reads only its unmade slices, and the retries-exhausted alert what the
row still owes once it is marked failed, netting the refunds its final attempt
recorded. The officers are alerted once per refused slice - by the write that
first moves it off the key it was planned under (a pre-persisted door's
re-plan - a cancellation's, a booking edit's (#4992) or a refund request's
(ALP-921) - or the runner's) - and again if the retries run out.

Every other card refund door keeps a refusal owed too (#4103, `INV-PAY-130`). A
door whose row is written before its attempt - a booking edit's own-card
refund (written in the edit's transaction with its frozen plan, #4992), the
edit financial review, the treasurer-approved late capture, the duplicate
capture and the capacity race, as the cancellation does - re-plans that row while it is `PENDING` with no
attempt, once per refusal (compare-and-set on the row's plan), including a
refusal before a later slice threw, and never closes it. The superseded-payment
runner asks under its row's key first and moves a refusal to a one-slice plan on
its next key. The late-capture webhooks hold a refused capture for a treasurer
(an `OPEN` approval task) whatever the setting, so they write no "refunded"
record; the approval asks on the key generation the recorded refusals count to.
The Xero repair pass fails on a refusal and records only what Stripe made; a
re-run moves each slice to the key generation its recorded refusals count to,
so it asks afresh. The legacy group settlement refund (plans frozen before
#3653) and the superseded group intent's webhook refund fail on a refusal as on
a throw; each retry's key moves past the refusals Stripe holds on the intent
for that refund, so it asks afresh.

A refund Stripe accepted (`pending`) and failed later is owed again (#4104,
`INV-PAY-128`), by one row. The one writer of a charge's refund rows
(`recordStripeRefundsAgainstTransaction`) sees it exactly once: its guarded
counted -> refused write, or a door or worker told `pending` by a replayed key
while the row already says refused (the event came first). In the same
transaction, under the Payment row lock it already holds, it finds who owes it:
a row of its own, or a slice already recording it (`failedRefundIds`), means
nothing more; the open row that counted it - the slice marked with it
(`madeRefundId`), or the unmarked slice "Refunds owed" fills with it as the
payment stood before the failure when the refund carries exactly the metadata
that row's runner sends (`cardRefundOperationRefundMetadata`) - has that slice
moved to its next key; with none, a new row is raised per failed Stripe refund, for exactly its amount on
its charge, under a key Stripe has never seen, recording on its slice which row
made the refund (`madeByOperationId`, #4166): the one row on the payment whose
runner metadata the refund carried, or among several the one whose slice it
fills, else null. A row someone may be writing (a
worker's attempt, or a row no worker has claimed yet) is never moved: the
failure is retried later, or, met by that row's own door or worker replaying
its key, handed back to it as refused. A closed row is never reopened. A new
row is raised dead - for "Paid another way", alerted - when the refund was
itself such a retry, or Stripe created it before the cutoff migration
(`20261115010000_card_refund_failed_later_cutoff`) finished (every refund, with
a migration history that lacks it): it may have failed while nothing could
notice, and may already have been paid by hand. So too (#4210, `INV-PAY-142`)
when a row that may have made it - any whose runner metadata it carries, or
whose slice it fills - or a row raised for an earlier failure of that debt
(#5535) was closed "Paid another way" (a completed close record keyed on that
row, read under the same lock), or a row an Undo or a part close then moved
that debt to was: the close's bank transfer may
already have paid it, so an officer checks it. A refund naming no booking of
the payment (made in the Stripe dashboard, or a legacy group refund) is taken
out of the refunded total, alerted with its Stripe id and audited, never
re-sent, unless an answer or a bank close had counted on it (`INV-PAY-190`): that
is owed on a dead row of its own. Two ways
in: the `refund.failed` webhook (and `refund.updated` / `charge.refund.updated`
where subscribed), and the payments cron, which reads each card refund still
recorded `pending` back from Stripe, least recently read first. The officers
are alerted once per decision, after commit. Closed as "Paid another way", a
row owing a failed-later refund - its own, or a re-planned slice - whose card
refund note is still in Xero (the payment's notes cover more than its card
cash) notes only what that excess does not cover
(`failedLaterCardNoteCoverCents`), and the close counts as noted.

The treasurer says "paid back in full" or "paid back part of it"; the route
refuses an amount that does not match the answer, and any close for $0 - a row
that owes nothing is not offered (#3924 round 7). A part close ENDS the refund:
the rest stops being owed anywhere, and a later review's netting counts the
refund at its full raised amount (owner, 8 Oct 2026: "Difference is gone"). The
close makes no Stripe call. In Xero every kind queues a bank-transfer refund
credit note for exactly the amount paid back, keyed on the close's task and
dated the close's club day, where there is an invoice to credit (owner, 8 Oct
2026: "Raise a refund note for all"). The note is sized by the close's record
less what its own notes already cover, never by the payment-wide gap (#3924
round 8), and its Xero key is the close and what its own notes cover, so a
retry after a crash is answered with the same note whatever else landed
(round 9). A late card charge's refund is credited
against the charge's own receipt, named by its invoice id; when Xero has none,
the close queues that receipt (the kept-charge invoice, on the approval task,
put back to PENDING if it failed before it could have reached Xero) and the
receipt's worker queues the note after it records the receipt's link (owner,
8 Oct 2026: "Record receipt, then credit"). When the receipt is already on its
way - a change's supplementary invoice for the capture, queued, sending or
FAILED - the close queues nothing and takes the same waiting key; that
invoice's worker runs the note step once it is sent (round 8). Since #4381
(`INV-PAY-144`) a late charge for a booking change on an invoiced booking is
recorded by the keep's split instead, decided under the approval task's row
and then the change's anchor:

```text
close (no receipt in Xero) -> KEPT_LATE_CAPTURE_INVOICE PENDING, no note
close (no receipt in Xero; a change capture on an invoiced booking, #4381) ->
  an invoice bills the change -> ADDITIONAL_CAPTURE_RECEIPT PENDING, no note;
    its worker runs the note step once the payment is linked
  nothing bills it -> KEPT_LATE_CAPTURE_INVOICE PENDING, less what another
    writer records
  another writer records all of it (owner, 28 Nov 2026) ->
    one invoice in Xero records the whole capture -> plan `now`: the bank
      note PENDING with the close, crediting that invoice
    the credit-release sweep holds it -> waiting key, nothing queued; the
      close marks the capture REFUNDED, and the sweep's next run records it
      as captured (#4380, lane choice 7 Dec 2026), then queues the note, so
      it is never recorded by hand
      (PAID_ANOTHER_WAY_REFUND_NOTE_AWAITS_CREDIT_RELEASE)
    the sweep already recorded all of it (#4380) -> plan `now`: the bank
      note PENDING with the close, crediting the sweep's invoice
    anything else -> nothing, plan `none`; the repair tool names it
  the change's own unsent invoice names it -> KEPT_LATE_CAPTURE_INVOICE
    PENDING for the gross capture, as before
  no change readable -> nothing, plan `none`; the repair tool names it
receipt worker: invoice + Stripe payment sent
  -> transaction 1 under the approval task's row: receipt link written
  -> transaction 2 under the same row: bank-transfer REFUND_CREDIT_NOTE
     PENDING (keyed on the close), unless one was already asked for it
  -> receipt row SUCCEEDED (or PARTIAL)
note step fails -> receipt row FAILED with its link standing; its retry finds
  the invoice and payment linked and runs only the note step
receipt FAILED unsent -> no note; the repair tool's
  PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT retries (or queues) it,
  and the note follows (#4381: a change capture's receipt never queued is its
  KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO, applied by the close's split again)
receipt FAILED after it may have reached Xero (payment linked, or the invoice
  call attempted) -> left FAILED for an officer, who checks Xero, then retries,
  or marks it resolved and records the refund by hand if it is there;
  a close finding it so reports receipt-held-for-officer, never queued (round 9)
close (receipt on its way: a change invoice) -> waiting key, nothing queued
  (refund-note-after-failed-receipt when that invoice FAILED, round 9;
  receipt-held-for-officer when it FAILED after attempting the call, round 10)
change invoice sent -> its row SUCCEEDED, then the note step under the
  approval task's row: bank-transfer REFUND_CREDIT_NOTE PENDING
change invoice FAILED -> an officer's retry puts that row back to PENDING with
  its queued payload (round 9), so it is sent from its own row and the note
  step follows; never an inline replay on a new row that names no capture.
  Round 10: only for a capture an approval task owns; refused (409) when the
  change already carries an active SUPPLEMENTARY_INVOICE link - mark it
  resolved, and the receipt is that linked invoice. Round 11: the close's
  share is not recorded by hand; the nightly credit check or the repair tool
  raises its note. Round 12: the capture's card refunds are recorded by hand,
  and the 409 names them: every card-refund path reads the resolved row as
  resolved by hand, so no note is raised. Round 13: it names what no card
  note in Xero answers; with no close, or a $0 one, it says any later card
  refund is recorded by hand. Round 14: it says to mark the row resolved
  first, before anything is recorded by hand; names a card note sent with no
  reply (executed payload, no credit note id) apart, to check in Xero before
  recording; and while the card verdict still names an invoice in Xero, sizes
  as the note writer does and says nothing of later card refunds
note step never ran (receipt in Xero, no note asked) -> the repair tool's
  PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED queues it through the same step
  (round 8), and the nightly credit check runs the step for every payment
  its closes' notes do not cover (round 9)
note FAILED -> Retry in background in Xero Operations; the nightly credit
  check returns the existing row and never retries it
receipt (change invoice or own receipt) resolved by hand before the app sent
  it, whatever the close planned, before any note row -> no note; the repair
  tool's report-only PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND names the
  capture's own card refunds less the notes naming it, plus the close, to
  record by hand (round 9, sized so in round 12), in place of
  KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND; not raised once a note row of the
  close exists (round 10), and otherwise raised on every run, since a refund
  recorded by hand writes no row. A row resolved by hand after the app sent
  it, or a change linked in Xero, is the app's invoice for the close (round
  11: the paid-another-way verdict only): recorded against its id, and the
  close's note follows. Every card-refund path still reads it resolved by
  hand, so its card refunds get no note: the report-only
  LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND names them to record by hand (round
  12), with or without a close, raised on every run. Round 13: on that
  card-refund verdict alone - so also a change invoice resolved before the
  app sent it (#4038), and a close whose note row exists - and sized by the
  card notes in Xero only. Round 14: a note never sent (queued payload, still
  queued or FAILED before it called Xero; round 15: or refused, a 4xx) is
  recorded by hand; one that may be in Xero (executed payload, no id, no
  refusal) is named apart by every record-by-hand finding, to check in Xero
  first. Round 15: a note is in Xero by its id, or by its active refund-note
  link naming the capture, so an officer's retry on a new row with no queue
  type counts, once. Each
  capture is named once: the kept invoice's finding (only where the card
  verdict is resolved by hand, #4039), the close's, or this one; none where
  the app raises the card note
```

A close Stripe also paid is listed as paid twice. The treasurer marks it
Resolved once it is sorted out with the member (owner, 9 Oct 2026): a note,
kept on the close's task and audited under `payment`; the row leaves the list
and comes back only if Stripe refunds the card for it again. No money moves:

```text
listed paid twice -> Resolved (finance:edit, a note, refused (409) unless the
  card figure is the one the dialog showed; one status-guarded write on the
  close's task, guarded on the resolution it carried; audited)
Resolved -> listed again (a later card refund for the same close)
```

It refuses an organiser child's refund (#3653) and a group
organiser-cancel settlement's refund (`isOwedCardRefundOperation`); a
superseded intent's refund closes whole, never at nil, and only while its
charge still holds exactly what it owes. The rules are
`INV-PAY-121` and `INV-PAY-122`; the lock is registered as
`lockDeadCardRefundRow#1`, shared with "Nothing left owed" and "Try the card
again" (#4368). To verify:
`card-refund-paid-another-way.test.ts`, `open-card-refund-owed.test.ts`,
`xero-kept-late-capture-ledger.test.ts` (round 6: the Xero books of a late
charge's close, whatever order the outbox runs in) and
`card-refund-paid-another-way.realdb.test.ts` (a double click closes once; a
refund recorded while the close waits for the payment row is refused with a
409; a close that waits on the approval task's row behind the receipt's worker
reads the receipt recorded and queues its own note - both against the real
receipt worker since round 8; the receipt's note step runs at most once; the
gap's close share agrees with coverage, a PARTIAL note and a covered second row
included; a close's note is sized by its record; a Resolved double click writes
once), `card-refund-paid-twice.test.ts` and `xero-booking-repair.test.ts`
(rounds 7 and 8: the receipt and note findings).

### Confirm-pending saved-card charge (#3268)

`confirmPendingBookings` claims a hold-expired booking (PENDING -> CONFIRMED
under `lock(1)` + the lodge lock), charges the saved card off-session, and on
success moves it to PAID. A THROWN charge used to be one outcome — release the
claim, alert admins, retry next run — which retried a permanently unusable card
24 times over four days. It is now two:

```text
charge throws -> claim released (booking back to PENDING, beds reconciled away)
  -> classify (src/lib/saved-card-charge-failure.ts)
     retry    -> admin alert, same card next run            (as before)
     terminal -> card retired everywhere + member told once + admins told once
                 (both owed from the clear's commit, #5433 PR 4)
                 -> next run takes the no-card path for this booking
```

The full decision table and the row-clearing contract are in "Payment
Lifecycle" above and `INV-PAY-054`. To verify: the classifier table
(`saved-card-charge-failure.test.ts`) and the cron's terminal branch
(`cron-confirm-pending.test.ts`, "#3268").

### Confirm-pending charge attempt is one ledger row with its own key (#3267)

The charge itself is one attempt row per Stripe key, minted inside the claim
transaction right after the Payment upsert (`beginSavedCardChargeAttempt`), so
a run that finds an earlier attempt still unresolved asks Stripe about THAT
attempt instead of charging again, and a run after a definite refusal starts a
fresh one:

```text
claim (lock(1) + lodge lock, PENDING -> CONFIRMED, Payment upsert)
  -> begin attempt: fresh row + key | replay unresolved row | end superseded row | REFUSE on captured cash
  -> commit
  -> #1992 sweep (link intents; attempt rows excluded by key prefix)
  -> chargeSavedCardAttempt: cancel superseded intents (best-effort) -> charge | retrieve
       succeeded  -> settle row SUCCEEDED -> markBookingPaymentSucceeded (as before)
       other      -> settle row (PROCESSING | FAILED) inside the locked release -> PENDING
       throws     -> definite: row FAILED first; ambiguous: row left PENDING
                     -> release claim -> #3268 classify (terminal retire / retry alert)
  REFUSED (captured row on a pending booking) -> claim rolled back, error alert, failed id
```

The states and the definite/ambiguous partition are in "Payment Lifecycle"
above and `INV-PAY-055`. To verify: `saved-card-charge-attempt.test.ts` and
`cron-confirm-pending.test.ts` ("#3267").

### Stale saved-card claim recovery (#4993)

A claim whose process stopped between the Stripe call and its release, or
whose release failed twice, would otherwise stay CONFIRMED and unpaid, holding
its beds, with no writer left to hand it back. Each `confirmPendingBookings`
run therefore begins with `recoverStaleSavedCardClaims`:

```text
CONFIRMED + savedCardClaimAt older than 30 min + Stripe Payment PENDING or FAILED
  -> lock(1) + lodge lock, re-read
     no marker / young marker / not CONFIRMED / not Stripe
       / Payment PROCESSING or settled / any captured row -> left alone
     otherwise -> PENDING, hold = marker time, beds reconciled,
                  marker cleared (guarded on the marker read)
                  -> critical `booking.saved_card_claim_recovered` audit row
  -> the same run's pending pass selects it (its hold has elapsed)
     -> beginSavedCardChargeAttempt replays the unresolved row by its own key,
        or begins a fresh row after a definite failure (`INV-PAY-089`)
```

A FAILED payment is a decline whose release then failed: Stripe's
`payment_intent.payment_failed` reconciles the aggregate from the FAILED row.
PROCESSING is left for its webhook, which ends it SUCCEEDED (the PAID settle
clears the marker) or FAILED. Recovery makes no Stripe call and writes no attempt row. A CONFIRMED booking
without a marker — an Internet Banking hold, a group booking, a claim made
before the column existed — is never touched. A recovery that cannot commit is
counted among the run's failed ids and retried next run. Racing the webhook's
adoption of a capture, either order is safe: recovery sees the captured row,
or it hands the booking back first and the capture settles it from PENDING.
To verify: `saved-card-charge-claim.test.ts`, `cron-confirm-pending.test.ts`
("#4993"), `saved-card-claim-marker-census.test.ts` and
`saved-card-claim-recovery.realdb.test.ts`.

## Two-Factor Login Lifecycle

```text
password, emailed link or Google accepted -> JWT session issued with twoFactorVerified=false
passkey button (no password) -> both steps done, kind PASSKEY; not sent to /login/verify (INV-AUTH-016)
no challenge owed (signInChallengeOwed: module off, no officer challenge) -> session treated verified for normal routing
module on + unenrolled -> protected layout redirects to /login/enroll
module on + enrolled -> protected layout redirects to /login/verify
required officer with an app or passkey (officerSignInChallenge, module on or off) -> /login/verify (ALP-810)
  app code, passkey or recovery code -> verified; emailed code -> 403, not counted, session stays unverified
challenge owed, not yet passed, a factor already held (a passkey counts) -> a new factor waits (enrolmentWaitsForSignInChallenge)
  send a code to enrol email, enrol an emailed code, set up or enrol an app -> 403, session stays unverified
  the emailed code a member already has enrolled is still sent: that is the challenge, not an enrolment
challenge owed, not yet passed, no factor held -> an emailed code or an app may be enrolled, the member's first factor
challenge owed, not yet passed -> add a passkey -> 403 whatever is held (registrationAllowed)
valid TOTP/email/recovery code -> server mints `<KIND>.<secret>` (the whole token is hashed, short TTL)
any code -> its try counted first (INV-AUTH-018): under five and no lock in force -> then checked; no room -> refused unchecked
TOTP code -> its time step claimed once (stored step null or lower -> set; else refused as a wrong code)
session update carrying that token -> jwt callback consumes it -> twoFactorVerified=true, twoFactorChallengeKind = its kind
refresh, officer challenge now owed (switch-on, new officer role), earlier pass not an app, app enrolment, passkey or recovery code -> twoFactorVerified=false -> /login/verify (passedChallengeStillStands, #4620)
client-forged session update without a valid token -> ignored, session stays unverified
fifth try counted -> 15 minute lockout stored and counter back at 0, before the code is checked -> a right code clears both
failed passkey -> the same counter increments -> 15 minute lockout at the fifth
enrollment accepted -> recovery codes stay visible until Continue -> replace document at server-resolved destination
verification accepted -> replace document at server-resolved destination
rejected or failed request -> retain challenge and correction flow, no navigation
```

Two-factor sign-in counts each try before it checks the code (`INV-AUTH-018`),
at sign-in, the identity re-check and both enrolment pages. The database counts
each try it admits, so at most five codes are checked before the lockout. A try
refused while the member is locked out adds no count
and does not extend the lockout. A successful sign-in, re-check or enrolment
clears the counter and the lockout. The counter is otherwise reset only beside
a lockout, which never moves backwards. A passkey (a signature, not a guessable
code) is counted when it fails, and is refused by the lockout check its sign-in
starts with (#5610).

To verify: Auth.js JWT callback claim handling, challenge-token single-use
consumption, protected route-group layout redirects, API guard rejection,
email-code expiry, TOTP skew window, TOTP single use (`INV-AUTH-014`:
`two-factor-totp-single-use.test.ts` and its `.realdb.test.ts` race), the
counted try (`INV-AUTH-018`: `two-factor-counted-try.realdb.test.ts`), recovery
code single-use consumption, lockout reset after successful verification, and
a new factor waiting for the sign-in challenge (`INV-AUTH-009`: "enrolment
while a member's sign-in challenge is open" in `two-factor-routes.test.ts`). The two successful panel exits share
one local document-replacement function (`window.location.replace`); destination
selection stays server-side, including safe deep links and nonce-bound private
family-invite returns. Neither exit renders that destination in a DOM attribute.
Enrollment waits for explicit **Continue** so the member can save recovery codes.
Rendered panel tests cover accepted, pending, rejected and network-failed requests;
direct browser journeys require protected content after Continue and verification,
without a later helper navigation (#4060).

## Recent authentication (#4616)

A session carries `lastAuthenticatedAt`, separate from `sessionIssuedAt`.
`requireRecentAuth` (`INV-AUTH-008`) is the one check. Listed routes call it
(`INV-AUTH-010`). Enforcement is on (#4620); setting
`OFFICER_SIGN_IN_ENFORCED` back to false is the one-line rollback, under which
`requireRecentAuth` and `requireEnrolmentProof` pass without reading the
session (the lost-factor reset still asks).

```text
password sign-in, no authenticator factor still owed -> lastAuthenticatedAt = now
  an email factor does not count as owed
  jwt sign-in branch, after the member reload, credentials provider only
authenticator-app or passkey challenge consumed -> lastAuthenticatedAt = now
authenticator-app or emailed-code enrolment (challenge kind TOTP_ENROLMENT or EMAIL_ENROLMENT) -> sign-in finished, no proof time, no second step
emailed link, Google, recovery code, or emailed code -> stamp unchanged
emailed-code sign-in challenge -> lastEmailCodeProvedAt = now, stamp unchanged
every sign-in challenge (app, passkey, emailed code, recovery code) -> signInSecondStep = its kind, from the hashed prefix
a challenge with no proof prefix -> stamp unchanged
session.update carrying lastAuthenticatedAt or a proof kind -> ignored
step-up proof accepted -> server mints SessionReauthChallenge (keyed hash, two minutes, one member)
  authenticator-app code when they have an app
  passkey when one is stored (#4617, INV-AUTH-009); the same assertion as sign-in
  password only when they have neither
  emailed code or recovery code -> refused, and the failure counts
session update carrying that challenge -> jwt callback claims the row (consumedAt was null) -> lastAuthenticatedAt = now
  and, when the proof was an app or a passkey (prefix in the hashed token), lastFactorProvedAt = now
authenticator-app or passkey sign-in challenge -> lastAuthenticatedAt and lastFactorProvedAt = now
replay, expiry, another member, or a forged token -> claim matches nothing, stamp unchanged
five authenticator tries, each counted before it is checked -> the existing two-factor lockout
wrong password proofs -> the existing per-account password throttle
requireRecentAuth -> pass while the stamp is at most 5 minutes old; otherwise 403 REAUTH_REQUIRED
add an app, passkey or emailed-code factor, remove a passkey, or regenerate recovery codes -> requireEnrolmentProof
  lastFactorProvedAt at most 5 minutes old -> pass
  app or passkey held, otherwise -> 403 REAUTH_REQUIRED; the dialog offers that factor (#4620 decision), even after an emailed-code sign-in
  emailed code held and asked at sign-in (club-wide module), no app or passkey, lastEmailCodeProvedAt at most 5 minutes old -> pass
  emailed code held and asked at sign-in, otherwise -> 403 SIGN_IN_AGAIN_REQUIRED
  signInSecondStep RECOVERY -> 403 SIGN_IN_AGAIN_REQUIRED, never a pass
  no factor held, sign-in at most 5 minutes old -> pass; a password confirmation alone -> 403 SIGN_IN_AGAIN_REQUIRED
  signed in with a recovery code -> refused until a proof with a factor; otherwise the way back is the factor reset
  the enrolment pages may still reach /api/auth/reauth
the dialog replays the refused request once, body unchanged; a second refusal is not replayed
```

To verify: `recent-auth.test.ts` (the window on the frozen clock, the typed
refusal, and an emailed-link session with no stamp), `auth-session-refresh.test.ts`
(a client-supplied stamp is ignored; a password or authenticator app writes it;
an emailed link, Google, a recovery code, an emailed code, and an app
enrolment do not; a consumed reauthentication challenge refreshes it; an
emailed code writes only its own proof time, and an emailed-code enrolment none),
`enrolment-step-up.test.ts` (changing a factor without a recent proof is
refused, including after a recovery-code sign-in or, for an emailed-code
member, a password confirmation), `factor-change-proof-census.test.ts` (every
route that changes a factor asks and returns the refusal), `session-reauth.test.ts` (an emailed code is
refused and a failed proof counts), `session-reauth.realdb.test.ts` (two
concurrent consumes, one success), `confirm-its-you-dialog.test.tsx` (the
replay is once, body unchanged), and `webauthn.realdb.test.ts` (one of two
challenge claims, and one of two counter updates).

## Officer two-factor (#4618)

Who must hold an authenticator app or a passkey (`INV-AUTH-012`). The
requirement is recomputed on every session refresh. It runs while
`OFFICER_SIGN_IN_ENFORCED` is true, as it is since #4620. Rolled back, nothing
here runs except the reset: it also runs while the club-wide module is on
(`factorResetAvailable`), for any member, and then stamps no grace.

```text
not required -> required: becomes Full Admin, gains a role that requires it, or the club turns the policy on
required, no app or passkey, no grace stamp -> in grace (twoFactorGraceStartedAt = now, the app clock, set once)
in grace -> gated: club midnight after (first club date + grace days); 0 days gates at once
gated -> only /login/enroll, /login/verify, /profile, sign-out, /api/auth/reauth and the enrolment APIs answer
in grace or gated -> enrolled: authenticator app or passkey saved (an emailed code does not count)
enrolled -> enrolled: removing the last app or passkey is refused with 400
enrolled -> reset: another Full Admin after step-up, or `auth:reset-factors`
  factors cleared, sessions ended, outstanding passkey sign-in tickets deleted, factorsResetAt = now (the app clock), member emailed;
  a required officer's missing grace stamp is set to the same instant
reset -> gated: the next sign-in of a required officer; no new grace period
reset -> in grace: a member reset before the rule reached them, on first exposure
reset -> enrolled: enrolment from a session issued after the reset; an older session gets 409
  enrolling also needs a recent proof (INV-AUTH-008): with no factor held, a sign-in from the last 5 minutes
required -> not required: the role or policy goes, or the member can no longer sign in
enrolled, any sign-in -> challenge owed until an app code, a passkey or a recovery code passes (ALP-810)
challenge owed, a factor held -> no new factor enrolled until it passes; nothing held -> enrolment open (ALP-810)
```

To verify: `officer-two-factor-required.test.ts` (who is required, grace on the
club calendar at 0, 14 and 60 days, no grace after a reset, first grace for a
member reset before promotion),
`officer-two-factor-gate-callers.test.ts` (the allowlist and every gate
caller), `officer-factor-reset-route.test.ts` (each refusal of the reset
route), `webauthn.test.ts` (the last passkey is kept, under the member lock),
and `officer-lockout-walk.test.ts` (who is challenged at sign-in, module on and
off, how each factor state finishes, and that each still gets in).

## Admin Role Preview Lifecycle (#4812)

View-only preview of admin as one access role, for a Full Admin. Off until
`ADMIN_PREVIEW_LIVE` is on; while off, the control route answers 404 and no
guard reads the cookie.

```text
none -> previewing: POST /api/admin/preview-role {roleToken}
  Full Admin only; ADMIN_PREVIEW_STARTED audited, then the signed cookie set
previewing -> previewing (another role): POST again
  ADMIN_PREVIEW_STOPPED for the old role, ADMIN_PREVIEW_STARTED for the new
previewing -> none: DELETE /api/admin/preview-role (Exit)
  ADMIN_PREVIEW_STOPPED audited, then the cookie cleared
previewing -> none: sign-out whose response deletes the session cookie
  ADMIN_PREVIEW_STOPPED audited (a failed read or audit never blocks it), cookie cleared
  a refused sign-out (no CSRF token) leaves the preview
previewing -> none: sign-in callback that issues a session cookie -> cookie cleared
previewing -> none: two hours after the start, or the member is no longer a Full Admin,
  or the role is gone or has no admin area, or another member signs in on the browser
  (the cookie is signed for its member) -> not honoured; no audit row
```

While previewing, every write the guards see is refused with 403
`Preview is view only`, and reads run as the previewed role.

## Password Sign-In Throttle (#4609)

A per-account count in front of the password check (`INV-AUTH`). It keeps no
status column: the state is the `LoginThrottle` row's count and its last
counted attempt, read through the pure policy in
`src/lib/login-throttle-policy.ts`.

```text
no row / count < 5 -> free: attempt claimed (count+1) before the password compare
count >= 5 and now < lastFailureAt + wait(count) -> waiting: dummy compare, LOGIN_THROTTLED, nothing counted, no member read
waiting and now reaches lastFailureAt + wait(count) -> free for one more claimed attempt (wait doubles 30 s -> 15 min)
valid password (any count, after a claim) -> row deleted (cleared)
completed password reset -> row deleted (cleared)
an hour with no counted attempt -> count reads as 0; idle sweep deletes the row
store failure -> same states, counted per process at the #1142 divided budget
```

Authenticated change-password checks use the same claim/wait/clear transitions
(#4640), keyed on the member's stored email after session validation. A waiting
request answers HTTP 429 with `LOGIN_THROTTLED`, without comparing a password;
an admitted valid current password clears the shared count before the change.

To verify: `login-throttle-policy.test.ts` (the waits and the idle reset on the
frozen clock), `login-throttle-auth.test.ts` (through the real password provider
and change-password route)
and `login-throttle.realdb.test.ts` (the row lock under forced interleavings).

## Magic-Link Sign-In Lifecycle

Passwordless email sign-in (issue #2034, epic #2030). Additive to password
login, module-gated (`magicLink`, default off), and never an email-verification
bypass. The token is a single-use, SHA-256-hashed `MagicLinkToken` (the same
primitive as password reset).

```text
member requests link (POST /api/auth/magic-link) -> ALWAYS {success:true} (enumeration-safe)
  over the per-account request limit (#4613, INV-AUTH-005) -> silent no-op, zero email, decided before the module flag or any Member read
  module off, unknown, canLogin=false, inactive, or unverified -> silent no-op, zero email
  module on + active + verified -> old tokens deleted, one fresh token minted, link emailed (magic-link-login, sensitive-log redacted)
open /login/magic?token=… -> page with a "Sign me in" button, nothing spent (INV-AUTH-017)
press "Sign me in" -> signIn("magic-link") verify provider:
  bad format / missing / used / expired token -> rejected (generic failure)
  conditional claim updateMany({id, used:false}) count===1 -> claimed (two concurrent clicks -> at most one session)
  member gate: canLogin && active (else reject); unverified -> EMAIL_NOT_VERIFIED; forcePasswordChange -> refuse, point to Forgot password
  success -> JWT issued with twoFactorVerified=false (2FA member still routed to /login/verify)
TTL: read from LoginSecuritySetting.magicLinkTtlMinutes (#2033) via loadLoginSecuritySettings(), default 15, clamped 5..60
```

To verify: enumeration safety (4 no-op cases + zero email), module-off no-op,
the conditional-claim single-use race, expired/tampered rejection, the
archived/dependent and forcePasswordChange refusals, the unverified block, that
the emailed link's HTML never persists in `EmailLog`, and that a 2FA-enrolled
member still lands on `/login/verify`.

## Passkey sign-in lifecycle

A passkey saved on the profile signs the member in alone (#4614,
`INV-AUTH-016`). No email is collected. The passkey is both steps, so a
required officer is not asked again.

```text
POST /api/auth/passkey/options -> no member lookup; cross-site refused before the limiter
  two-minute challenge stored with memberId null
device prompt -> discoverable passkey, user verification required
POST /api/auth/passkey/verify:
  body over 16 KiB, or not JSON -> PASSKEY_SIGN_IN_FAILED (no ticket)
  claim the unexpired null-member challenge (one of two concurrent claims wins) -> else the same generic body
  load the credential by id, verify the assertion (library counter 0) -> else the same generic body
  a present user handle must equal that member id; a missing handle is accepted
  a backwards counter is audited only after the signature is accepted, then refused
  counter compare-and-set -> a lost counter is audited and refused
  inactive, deleted, canLogin off, kiosk, or two-factor lockout -> the same generic body, no ticket
  email not verified -> EMAIL_NOT_VERIFIED (only after the proof)
  forcePasswordChange -> PASSWORD_CHANGE_REQUIRED (only after the proof)
  under the member factor lock, the credential row is already gone -> the same generic body, no ticket
  else issue a 60-second ticket naming that credential; only the hash is stored; already-expired tickets are deleted
signIn("passkey", { ticket }) -> deleteMany of that hash while unexpired must delete one row
  that credential must still belong to the member; the same account gates run again
  lastLoginAt update is warn-only, except a missing member (P2025) returns null
jwt, after refreshSessionToken -> kind PASSKEY and both verified flags only while that
  credential is still held and the session was not ended; five-minute clock starts
  removing that passkey ends the session; landing skips /login/verify
```

To verify: `passkey-sign-in.test.ts` (no member read, one generic body,
special codes only after proof, user handle, counter, ticket replay, account
gates), `passkey-sign-in-auth.test.ts` (kind PASSKEY and both flags after
refresh, including a required officer; a password sign-in or a client session
update cannot), `webauthn.realdb.test.ts` (one winner of two null-member
challenge claims and of two ticket claims; a member-bound claim leaves the
null row; a reset that deletes the passkey under the member lock leaves no ticket),
and `login-form-passkey.test.tsx`.

## Google Sign-In Lifecycle (profile-initiated linking)

Google OAuth sign-in (issue #2035, epic #2030). JWT strategy, NO adapter.
Additive to password login, module-gated (`googleLogin`, default off, plus
`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`). **Profile-initiated linking only** —
no account is ever created from Google, and login never matches by email
(closes the Workspace-domain takeover). Sign-in resolves a member solely by the
pinned subject id `Member.googleSub`. The single Google provider serves both
login and linking; the `signIn` callback disambiguates via a short-lived,
HttpOnly, HMAC-signed link-intent cookie set by the authenticated
`POST /api/profile/google/link/start`.

```text
LINK (signed-in member, profile > Connected accounts > Connect Google):
  POST /api/profile/google/link/start -> sets signed link-intent cookie (binds memberId), then signIn("google")
  Google OAuth round-trip -> signIn callback sees the intent cookie:
    module off -> refuse -> /profile?googleError=disabled
    email_verified !== true -> refuse -> /profile?googleError=unverified
    sub already linked to ANOTHER member -> refuse (audited) -> /profile?googleError=already_linked
    member already linked to a DIFFERENT sub -> refuse (audited) -> /profile?googleError=account_conflict
    else -> pin Member.googleSub = profile.sub (audited, security), RETURN redirect STRING
            -> Auth.js redirects BEFORE minting a session (no identity switch) -> /profile?googleLinked=1
UNLINK: POST /api/profile/google/unlink -> googleSub = null (audited); password login always remains

LOGIN (/login "Continue with Google", shown only when module on + creds present):
  Google OAuth round-trip -> provider profile() resolves by googleSub === profile.sub (login-capable only):
    no match -> unlinked -> /login?error=google_unlinked (NEVER email-match, NEVER provision)
    inactive or unverified -> refused -> /login?error=google_refused
    forcePasswordChange -> /login?error=google_password_change
    resolver throws (DB error mid-resolve) -> failed (fail-closed sentinel) -> /login?error=google_failed
    eligible -> same user shape as password login -> lastLoginAt bumped
  signIn callback: module off -> /login?error=google_disabled (even for linked members)
    lastLoginAt bump hits P2025 (member row gone -> id would dangle) -> refuse -> /login?error=google_failed
    eligible -> allow -> JWT issued with twoFactorVerified=false (2FA member still routed to /login/verify)
  jwt callback (every request): token.id resolves to NO member row -> sessionInvalidated=true
    member deleted (#2620), canLogin=false, or sessionsRevokedAt later than the session's
      issue time (#3603) -> sessionInvalidated=true (INV-LIFE-014, INV-LIFE-092). The database
      stamps sessionsRevokedAt when login goes on -> off, so a session from before a switch-off
      is refused after login is switched back on too, whichever cookie is presented; a token
      once invalidated also stays invalidated (sign-in racing the switch-off, clock skew);
      the member signs in again for a new one
    now >= sessionIssuedAt + the maximum session age (club setting, default 7 days, 8..720 h;
      the lodge kiosk's own 30 days), or no readable sessionIssuedAt -> sessionInvalidated=true
      (#4611, INV-AUTH-007). Only sign-in stamps sessionIssuedAt; no refresh, role change or
      two-factor verification moves it
    -> auth() reads null everywhere -> single redirect to /login rendering the form
       (breaks the /dashboard<->/login loop for dangling sessions; #2229)
```

To verify: sub-path sign-in; the email-match-without-link refusal (takeover
regression — no auto-link, no provision); the unverified-email link block; the
link/unlink/re-link audited flows; the sub-already-linked-to-another and
member-already-linked refusals; archived/dependent/forcePasswordChange refusals
even when linked; the module kill-switch in both directions; that a linked
2FA-enrolled member still lands on `/login/verify`; that a resolver throw or a
dangling member id refuses/invalidates instead of minting a session (#2229);
that a session ends at its maximum age on the frozen clock however often it
refreshes (`auth-session-max-age.test.ts`, #4611);
and that every refusal renders a visible friendly message via the
`/login?error=…` wiring.

## AI app connection lifecycle

A member's approval of one AI app (`McpGrant`, ALP-653, `INV-MCP-004`). Module
`mcpServer`, default off. The connection carries the approving browser
sign-in's `sessionIssuedAt` and two-factor result, and is used only while it is
ACTIVE and still allowed (`INV-MCP-002`, `INV-MCP-005`). Statuses: `ACTIVE`,
`REVOKED`, `EXPIRED`; both end states are final, and reconnecting creates a new
connection.

```text
member presses Allow on /connect/authorize -> ACTIVE + one single-use code (5 minutes)
  same transaction: the member's earlier ACTIVE connection to the same app -> REVOKED (replaced)
  same transaction: the member's ACTIVE connections with no token and no unexpired code -> EXPIRED (never-completed)
app exchanges the code (PKCE verifier) -> ACTIVE, listed: one access token (1 hour) + one refresh token
app renews with a refresh token -> ACTIVE: that refresh token used, a new pair issued
ACTIVE -> REVOKED (member-revoked): member disconnects on Profile -> Connected AI apps
ACTIVE -> REVOKED (admin-revoked): officer disconnects on Admin → Help & system → AI app connections
ACTIVE -> REVOKED (app-revoked): app presents either token to /api/mcp/oauth/revoke
ACTIVE -> REVOKED (code-reuse): a used code is presented again, or the code's usedAt claim is lost
ACTIVE -> REVOKED (refresh-reuse): a used refresh token is presented again, or its usedAt claim is lost
ACTIVE -> EXPIRED (session-ended): on use or token issue, the session refresh ends the approving sign-in
  (password changed, login disabled, maximum session age passed, member gone, or the approving passkey removed)
member deleted or merged away -> the member's connections are deleted with the row (no status written)
module off -> no transition: requests answer 404 and the connection stays ACTIVE
club policy refuses the holder (officers off, members off, unverified, kiosk) -> no transition: each use is refused until it allows them again
```

Every end goes through `endMcpGrants` in `src/lib/mcp/grants.ts`: it reads the
ACTIVE rows its filter selects, then claims them with a status-guarded
`updateMany` on `status: "ACTIVE"` that writes the end status, `endedReason`
and `endedAt`, and deletes the connections' tokens and codes whoever won. The
reason alone decides the status (`MCP_GRANT_END_REASONS` →
`END_STATUS_BY_REASON`):

| Reason | Status | Written by |
| --- | --- | --- |
| `member-revoked` | REVOKED | `DELETE /api/member/mcp-grants/[id]` |
| `admin-revoked` | REVOKED | `DELETE /api/admin/mcp/grants/[id]` |
| `app-revoked` | REVOKED | `POST /api/mcp/oauth/revoke` |
| `replaced` | REVOKED | approval of the same app by the same member |
| `refresh-reuse` | REVOKED | `POST /api/mcp/oauth/token`, `refresh_token` grant |
| `code-reuse` | REVOKED | `POST /api/mcp/oauth/token`, `authorization_code` grant |
| `session-ended` | EXPIRED | `resolveMcpGrantUse`, on `/api/mcp` or a token issue |
| `never-completed` | EXPIRED | the member's next approval, for one whose code was never collected |

**A lost claim changes nothing.** `endMcpGrants` returns how many rows it
ended; zero means each was already over. The member and officer disconnect
routes answer that as 404 and write no audit row, so two disconnects leave one
row. Ends the system or the app causes write no audit row in any case
(`INV-MCP-008`); `endedReason` is the record. The code and refresh-token claims
are separate status-guarded `updateMany`s on `usedAt: null`; losing one is
treated as reuse and ends the connection.

A connection the app never collected stays ACTIVE but is not listed (the
lists show ACTIVE connections with at least one token) until the member's next
approval ends it `never-completed`; its code is unusable after five minutes.

To verify: the `mcp-*.test.ts` suites in `src/lib/__tests__/` —
`mcp-oauth.test.ts` (a lost code claim ends the connection, a refused use does
not spend the code, refresh rotation and reuse, revocation ends the whole
connection), `mcp-principal.test.ts` (a missing connection or an ended sign-in
reads as signed out), `mcp-endpoint.test.ts` (a connection that may no longer
be used answers 401) and `mcp-module-off.test.ts` (module off answers 404).
The guide's [What has been tested](guides/mcp-server.md#what-has-been-tested)
records a local run of the whole lifecycle through the shipped proxy.

## Analytics Consent Lifecycle

Client-side state machine for GA4 consent (issue #975, reshaped by #2573). The
module must be enabled AND a valid GA4 measurement id must be stored in
`AnalyticsSettings` before anything renders at all, and the route must also be
analytics-eligible before the BANNER or the TAG appears. There is no
environment-variable path.

Route eligibility gates the banner and the tag; it deliberately does **not** gate
the public **Analytics preferences** control, which is offered wherever the runtime
is mounted — including a public page analytics does not run on — because in
banner-off mode it is the visitor's only way to opt out.

The club chooses one of two modes at Admin → Club settings → Integrations → Google Analytics.

Banner ENABLED (the default, and the recommended option):

```text
no stored choice, or one stored under an older consent revision
    -> banner shown; NOTHING sent to Google (no tag, no request, no ping, no consent signal)
visitor accepts  -> {choice:"accepted", revision, source:"banner"} persisted -> loader renders, analytics_storage granted
visitor declines -> {choice:"declined", revision, source:"banner"} persisted -> loader never renders
visitor dismisses (close) -> identical to declining
stored choice at the CURRENT revision -> banner suppressed, prior choice honoured
admin runs "Ask visitors to choose again" -> revision bumped -> every stored choice is stale -> banner shown again
```

Banner DISABLED:

```text
no stored choice                        -> loader renders automatically, analytics_storage granted
stored choice with source:"banner"      -> IGNORED once (a banner-era decline no longer blocks) -> loader renders
stored choice with source:"preferences" -> HONOURED at any revision (accepted -> loads, declined -> does not)
visitor opts out from the footer's Analytics preferences control
    -> {choice:"declined", revision, source:"preferences"} persisted
    -> consent update denied + window["ga-disable-<ID>"] set -> no further collection
```

Advertising storage, advertising user data and advertising personalisation are
denied in every signal, in both modes.

To verify: no `<Script>` at all while the banner is enabled and unanswered; the
loader rendering only when module enabled + valid stored measurement id +
eligible route + decision allows; decline and dismiss both mapping to denied; a
revision bump re-prompting; a banner-era decline being ignored in banner-off mode
while a preferences decline is not; and `send_page_view: false` with exactly one
sanitised `origin + pathname` page view per client-side navigation.

## Site Banner Display Lifecycle

Site banners (issue #994) travel a date-window lifecycle plus a per-browser
dismissal state.

```text
upcoming -> current -> past   (inclusive NZ date-only startDate..endDate window)
active toggle off -> hidden regardless of window
visitor dismisses -> hidden in that browser (localStorage site-banners.dismissed.v1)
admin edits the banner -> updatedAt changes -> dismissal invalidated, banner re-shown
```

To verify: the admin page's current/upcoming/past split, the inclusive
date-only comparison in NZ time, and dismissal invalidation keyed on
`updatedAt`.

## Paid-booking import batch lifecycle (#5005 child A)

The [import engine](design/booking-import.md) records each booking separately,
so a stopped batch resumes without creating a second booking. Admin → Bookings
→ Import Paid Bookings drives it (child C): confirm and reverse each run in
bounded slices the screen repeats.

| Entity | From | To | Guard and effect |
| --- | --- | --- | --- |
| Batch | absent | OPEN | Fresh preview digest matches; unique lodge/content batch key, actor and reconciliation totals recorded. |
| Row | absent | PENDING or REFUSED | Preview result recorded once per batch/reference. No uploaded file is stored. |
| Row | PENDING | IMPORTED | Under global, lodge and member-night locks, repeat all checks; status-guarded claim; booking, cash settlement (or free confirmation), ledger, journal and events commit together. |
| Row | PENDING | REFUSED | A failed under-lock check rolls back the booking; a PENDING-guarded write records the reason. |
| Batch | OPEN | COMPLETED | No PENDING rows remain; guarded update records completion once. |
| Batch | COMPLETED | REVERSED | Child B: the first reversal run claims it with a status-guarded update and records who and when. An OPEN batch cannot be reversed. |
| Row | IMPORTED | REVERSED | Child B: only while untouched (`INV-PAY-164`). Claimed under the manual reversal's locks, in the transaction that takes the payment back (a free stay: under global and lodge locks). The booking is then cancelled with no email. |

IMPORTED rows stay IMPORTED when kept by a reversal; REFUSED and REVERSED rows
are terminal. Repeated confirms find the same batch and skip decided rows. A
new file may retry a refused or reversed reference; the partial unique index
covers only IMPORTED rows. Confirm refuses a REVERSED batch. A REVERSED row
whose booking is not yet cancelled is finished by the next reversal run.
Children C, D and E add access, refund-as-credit and part-paid support
respectively.

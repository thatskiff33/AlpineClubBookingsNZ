# Additional Payment Chasing

Audience: Developer, Agent.

Prefix defined in this file: **`INV-ADDPAY`** — an outstanding additional
payment, who is owed one, who may pay one, and the quote/request holds and
refund-settlement rules that sit beside it.

Read this file when you are changing the additional-payment chase, the unpaid
finished-stay queues, a booking-request or quote capacity hold, or how a
reduction, refund or credit note settles.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines and the bracketed cross-file `[INV-*]` pointers
registered in the PR were added. Entries compacted under #4990 are the
exception: each keeps the rule, the code that enforces it and a link, and the
passages removed from it are archived as comments on the deciding issue it
cites. Do not restore that text; [`WORD_BUDGETS.md`](WORD_BUDGETS.md) holds each
entry to its length. `INV-ADDPAY-054` to `INV-ADDPAY-068` are splits made on
20 Dec 2026 under [`SCHEME.md`](SCHEME.md) §1.4.

## Additional-payment chasing (#2350), request holds and refund settlement

### INV-ADDPAY-001

Until #2350 nothing chased the member for an uncollected upward change and no
admin surface showed one. These rules now hold:

- **Who is owed anything at all.** `isAdditionalPaymentOwed`
  (`src/lib/additional-payment-chase.ts`) is the in-memory twin of
  `buildAdditionalOwedWhere` and tests BOTH halves: booking status in
  {`CONFIRMED`, `PAID`, `COMPLETED`} (one shared list,
  `ADDITIONAL_OWED_BOOKING_STATUSES`), and `additionalAmountCents > 0` with
  `additionalPaymentStatus` other than `SUCCEEDED`. The status half is not
  decoration: booking cancellation marks the additional intent `FAILED` (or
  leaves it PENDING where no intent exists) WITHOUT zeroing the amount, so an
  amount-only test would show cancelled bookings as owing and would email their
  members a payment demand. It takes the status as a required argument so a
  caller cannot forget it.
- **A deposit's balance is one such request** [INV-ADDPAY-053]: its cause is
  `balance`, and `bookingPartPaid` (`src/lib/deposit-balance.ts`), built on this
  test, is what says a booking is part paid.

### INV-ADDPAY-023

- **Who may PAY one.** The member-facing surfaces use a second, deliberately
  wider list, `ADDITIONAL_PAYABLE_BOOKING_STATUSES`: the owed list plus
  `PAYMENT_PENDING`, which the owed list drops only so the two admin queue
  counts sum. Both surfaces that can move money gate on it: the booking page's
  `AdditionalPaymentCard` and
  `GET /api/bookings/[id]/additional-payment-secret`. The member dashboard's owed
  total uses its own, wider query (`ACTIVE_BOOKING_STATUSES` + `COMPLETED`).
  **Every one of them excludes CANCELLED and BUMPED**, the invariant: a member
  is never shown, and can never complete, a card payment for a booking the club
  has stopped counting. Cancellation marks the additional intent `FAILED`
  without zeroing the amount, and a booking cancel cancels at Stripe only an
  outstanding intent, so a declined one stays confirmable at Stripe; this gate
  stops the app offering or completing it, and a capture that still lands is
  refunded by the late-capture backstop (#1350). A credit-paid card ask
  ([INV-PAY-047]) is raised only on these statuses.

  **The rule is about a RETIRED OBLIGATION, of which a cancelled booking is one
  case and a SUPERSEDED ask is the other (#3340).** A booking edit that raises a
  new extra retires the extra before it: minting the replacement ADDITIONAL
  PaymentIntent queues every other outstanding one on that payment for
  cancellation, a declined one included (#4422).

  The guarantees behind the cancellation at mint, and how a refund of a
  retired intent's capture is announced: `INV-ADDPAY-054`.

### INV-ADDPAY-054

Split from INV-ADDPAY-023 (20 Dec 2026).

All three of these are required. The cancellation is attempted SYNCHRONOUSLY
at mint, before the new client secret is returned. The secret route returns
the INTENT'S own amount and id, so the figure a member reads and the intent
the button confirms cannot come from different places. And `<Elements>` is
keyed on the client secret.

**"Cancelled at mint" is BEST-EFFORT, and the queued operation is the durable
guarantee**, including for a provider failure. When the recovery row is not
claimable, the retired intent stays confirmable until the cron reaches it, and
a capture in that window is caught by the compensating refund below, not
prevented. Every declined immediate attempt is logged with the intent it left
live.

A refund of a capture on a retired intent is announced once per recovery row
(#4690): a `booking.payment.superseded_payment_refunded` audit row, a REFUNDED
`BookingEvent` (discriminated so the cancellation narrative never reads it as
a settlement clause), an email naming what came back and what is still
owing, and an admin alert ([INV-PAY-047]).

### INV-ADDPAY-024

- **What the member is told.** While the stay is still ahead, the member is
  emailed at most twice per obligation: the club's
  `additionalPaymentReminderDays` (default 3) days after the extra was raised, and
  `ADDITIONAL_PAYMENT_FINAL_REMINDER_DAYS_BEFORE_CHECK_IN` (2) days before
  check-in. The pre-arrival reminder also names the amount when one is owing.
  Nothing is ever auto-cancelled or auto-expired, and the chase stops the
  moment `checkOut <= today` - a finished stay belongs to the queue above [INV-LOCKOUT-043].
  The one exception is a request for credit used elsewhere in the club's
  accounts, which has its own repeating chase [INV-ADDPAY-048].
  A deposit's balance is never chased by this chase or re-sent from the
  officer's button: only on the dates its due date sets [INV-ADDPAY-053].

### INV-ADDPAY-025

- **Nothing raised before the chase existed is chased, and the cutover is a
  fact rather than a plan.** An obligation whose episode started before the
  cutover is never emailed about by the cron: on first deploy every pre-existing
  delta is already past the first-reminder threshold, so without this the first pass
  would mail the whole backlog at once, and legacy rows with no ADDITIONAL
  transaction would date the demand from the payment row's creation rather than
  the day the price changed. Those deltas stay on every admin surface and can
  still be chased by hand — and the exclusion is per EPISODE, so a later upward
  change (or a member retrying a failed charge) is chased normally.

  The cutover is **derived, not hand-written**: it is the `startedAt` of the
  FIRST `CronJobRun` row for `additional-payment-reminders`
  (`resolveAdditionalPaymentChaseStartedAt`). If there is no such row, this pass
  is the first, so it sends nothing and the row it writes becomes the cutover —
  whenever the deploy actually happens. A hand-edited constant pinned to a
  migration date was the previous design and it was enforced by nothing: had the
  deploy slipped past it, every obligation raised in the gap would have been
  backlog mailed on the first pass, which is the exact failure the guard exists
  to prevent. Run rows are pruned after 90 days, which can only move the cutover
  forward to the oldest surviving run — still months behind anything this job
  chases, at most 30 days after it is raised. A read failure sends nothing that pass:
  not knowing where the cutover is must never mean "email everyone".

### INV-ADDPAY-026

- **What makes it idempotent.** Two nullable stamps on `Payment`,
  `additionalReminderSentAt` and `additionalFinalReminderSentAt`, written by a
  guarded `updateMany` BEFORE each send, so a cron rerun (or two runners
  racing) claims nothing and sends nothing. The stamps are read RELATIVE to the
  current obligation - which starts at the latest ADDITIONAL
  `PaymentTransaction.createdAt`, falling back to the payment row's own
  creation for legacy rows - so a stamp left by an earlier, settled delta never
  suppresses the chase for a later one, and no writer has to reset them.

  Every claim also FENCES the obligation the read decided on: the full owed test
  (booking status included), the exact `additionalAmountCents`, and no ADDITIONAL
  transaction newer than the episode being chased. The episode fence is the
  load-bearing one - a member retrying a failed charge mints a new Stripe intent
  and therefore a new ADDITIONAL transaction row at the SAME amount, which an
  amount-only pin would not notice; the email would quote the old obligation
  while the stamp (written at `now`) counted as the new episode's, burning its
  first reminder for good. A lost claim is re-read and re-decided rather than
  treated as another runner's win.

### INV-ADDPAY-027

- **One clock for automatic and manual, in both directions.** An admin can
  re-send the same email from the booking page (`POST
  /api/admin/bookings/[id]/additional-payment-reminder`, `bookings:edit`,
  audited). It writes the stamp for whichever reminder is currently due - and
  when that is the last-chance one it closes BOTH stamps, exactly as the cron's
  own final branch does. Writing only the day-N stamp made the cooldown
  one-directional: an admin re-send inside the pre-arrival window was followed
  by the cron's near-identical email at the next three-hourly tick.

  `ADDITIONAL_PAYMENT_RESEND_COOLDOWN_MINUTES` (60) is honoured by BOTH senders,
  in both directions: an automatic nudge inside the window refuses a manual one
  with a 429, and a manual one inside the window makes the cron read "not due"
  (in its decision AND in its claim's WHERE). Stamps alone were not enough — a
  manual send late on the NZ day before the last-chance window opens writes only
  the day-N stamp, and the next tick after NZ midnight would have found the
  final reminder unstamped and sent it minutes later. The cost is that a due
  reminder can slip to the following tick, three hours, not a lost email. On a
  send failure the stamps are given back, so a failed re-send never silently
  disarms the automatic chase.

### INV-ADDPAY-028

- **Only a transmitted message counts as sent, and a stamp is only ever spent on
  a message that went out or one that will be replayed.** `sendEmail` RETURNS
  rather than throws when it withholds a message (a suppressed address, a
  walk-in placeholder address, the "No emails" switch flipping on after the
  check), so both senders inspect the outcome. The manual re-send answers with
  what really happened instead of a success. Both then apply the SAME rule with
  the SAME single exception: the stamps go back, unless the withhold was an
  UNREADABLE "No emails" switch, which leaves a `FAILED` `EmailLog` row the
  retry cron replays (re-checking the switch first) — restoring there would risk
  the member getting two copies, so the 503 reply says the message is queued and
  tells the admin not to re-send rather than inviting a retry the cooldown would
  refuse.

### INV-ADDPAY-029

- **Silence is refused, not swallowed — and unreachability is checked before
  anything is claimed.** A booking with the "No emails" switch on is skipped by
  the cron with no stamp burned (so the reminder is still due once the switch
  comes off) and refused outright by the manual re-send with an explanation - an
  admin standing at the screen must not read a silent withhold as a successful
  send. Both fail CLOSED if the switch cannot be read. The cron additionally
  checks the recipient BEFORE claiming - a walk-in placeholder `.invalid`
  address, or an active bounce/complaint suppression - so an unreachable member
  costs one skipped pass instead of a burned stamp and a manufactured bounce row
  every three hours, and the reminder stays cleanly due for whenever the address
  is fixed or the suppression cleared. That pre-check is what makes the shared
  stamp rule above affordable in a job that runs eight times a day.

### INV-ADDPAY-002

Three side doors into the finished-unpaid state are closed at the door
(owner decisions 2026-07-11, #1723):

- **Past-dated waitlist force-confirm** (path 1, decision B — allow, flag at
  creation): a force-confirm that lands `PAYMENT_PENDING` on a booking whose
  check-out has already passed is allowed but flagged at creation —
  `createdUnpaidFinishedStay` in the audit details/metadata, an
  `unpaidFinishedStay` field in the route response, and an amber "Unpaid
  finished stay created" card on the admin waitlist page. $0 force-confirms
  (land `PAID`) and parked-for-review outcomes carry no obligation and are
  not flagged.
- **Upward modification of a settled past stay** (path 2, decision B): kept
  on the card additional-payment flow rather than blocked; the uncollected
  delta counts on the second queue above [INV-LOCKOUT-043].
- **Stale group join** (path 3, decision A — exclude): a group whose
  organiser booking's last night is over (`checkOut ≤ NZ today`, the same
  cutoff as the queues — a stay checking out today accepts no new joiners;
  an action window on dates, named as such by the stay-boundary invariant in
  "Booking Dates And Capacity", not a presence rule) leaves
  the joinable set entirely: `hasGroupStayFullyEnded` gates the public
  summary's `isJoinable`, the member join (409), the non-member join request
  (409 `GROUP_STAY_ENDED`), and the emailed-token verify (`not_joinable`),
  sitting directly after the open/deadline check and ahead of the
  payment-mode/active-booking gates.

### INV-ADDPAY-003

A booking left with only non-adults (YOUTH/CHILD/INFANT) requires admin
approval whether or not it was already paid, on every write that changes its
party. An adult counts only while operationally present: a member guest from
beyond the family still waiting to agree does not (`isGuestOperationallyPresent`,
the paid-up-adult rule's predicate; owner decision, #3770). A consent that
lapses without a write (an expired row the sweep could not remove) is not
re-judged until the booking's next write. Every
edit path — including single-guest self-removal, which is never blocked for a
written justification — flags the booking (`adminReviewStatus: PENDING`, with
an automatic note on the removal path) so it lands in the admin review queue.
Review parking moves a booking to AWAITING_REVIEW only from the pre-payment
statuses (DRAFT/PENDING/PAYMENT_PENDING — DRAFT parks in create parity, #2266,
with `draftExpiresAt` nulled so the 72-hour expiry cannot sweep a booking out
from under its reviewer); a paid or confirmed booking is flagged in place, and
approving it clears the review without re-opening the payment lifecycle.
Rejection cancels through the shared cancellation flow, which refunds captured
payments per the policy (a legacy DRAFT-status queue entry — pre-#2266 rows
only — is cancelled directly by the review route with a guarded
DRAFT → CANCELLED flip, since a draft holds no capacity and has no payment).
The invariant is also **enforced at the doors, not only at the writers**
(#2266): `confirm-draft` and `create-payment-intent`'s DRAFT arm both refuse
(409) any booking with `requiresAdminReview` and a non-APPROVED
`adminReviewStatus`, so even a writer bug that leaves a review-flagged DRAFT
behind cannot let a minors-only booking reach PAID with its review pending.

### INV-ADDPAY-004

Because a paid minors-only booking is deliberately **not** parked to
AWAITING_REVIEW (Option A / F27, issue #1372 — parking a paid booking would
collide with the captured-money invariant #1100), a second gate protects the
child-safety concern: while a paid/completed booking carries a PENDING admin
review it is **blocked from lodge check-in**. The block is reason-agnostic
(#1422) — ANY pending admin review gates check-in, not only the adult-supervision
reason (today the only such reason, but a future review type inherits the gate
automatically). Server enforcement lives in the shared
`checkinNotBlockedByPendingReviewFilter()` where-fragment, which **excludes** the
booking from the arrive/depart and roster generate/confirm queries
(`src/lib/lodge-date-scoping.ts`) so its guest resolves to null server-side
(arrive returns 404, roster-confirm 400); the check-in reminder cron skips it as
well. The lodge **guest list** (the roster staff read on the kiosk) is the one
surface that now **shows** the blocked booking rather than hiding it — flagged
"Blocked from Check-In — see Booking Officer" with its arrival toggle disabled,
so staff can see who is held while the booking stays un-arrivable server-side
(defense in depth). The booking keeps its PAID status throughout; clearing the
review to APPROVED makes it check-in-eligible again. When the flag newly trips on
a paid booking a best-effort admin email fires (template `admin-minors-review`,
gated by its own `adminBookingReviewRequired` notification preference #1422),
since nothing changes the booking's visible status to signal the block.

### INV-ADDPAY-005

The member **edit** panel collects this justification proactively (#2104). The edit
preview answers which children's nights the edit would newly leave with no adult
(`supervisionPreview`, `INV-HOST-056`), and the panel lists them with a required
reason field; it never decides the rule itself. An admin is shown the nights and
gives no reason, and a booking already waiting for a review is not asked again. As a
belt-and-braces fallback for a preview that is out of date, the modify route returns
the machine-readable `REVIEW_JUSTIFICATION_REQUIRED` code, on which the panel
reveals the same field and re-surfaces the request. The server
(`resolveModifyReviewUpdate`) remains the sole enforcer.

### INV-ADDPAY-006

A quote hold spans the whole quote lifecycle (issue #1254). Sending a quote
places the hold automatically: the held booking (AWAITING_REVIEW, a
capacity-holding status) reserves the beds/guest-nights before the send is
finalized, so a quote is never emailed for dates it cannot reserve — if the
lodge is full the send fails loudly (409). The hold survives acceptance: on
accept/approve the same held row becomes the request's converted booking and
moves AWAITING_REVIEW → PENDING, which keeps holding via rule (b) above [INV-CAP-004], so an
accepted-but-unpaid quote does not lose its bed before payment. Accept and the
no-payment cancel are serialized on the global booking advisory lock (#1311): the
cancel re-reads the held status under that lock and flips to CANCELLED only while
it is still AWAITING_REVIEW/WAITLISTED/WAITLIST_OFFERED, so a cancel racing an
accept can never clobber the just-converted PENDING booking back to CANCELLED —
the loser returns 409. The guest swap
at accept updates the held booking's existing guest rows in place (stable
`bookingGuest` ids) instead of delete-then-recreate, so an admin's pre-assigned
`BedAllocation` rows, #713 night sets, promo guest targets, and chore
assignments are preserved. The hold is released on cancel (requester declines
the quote), expiry, or a capacity-reduction bump: the quote-expiry cron
(`cron-quote-expiry-reminders.ts`) frees the bed behind any SENT quote whose
response link has lapsed, and the accepted-but-unpaid booking is released by
the same hold-deadline machinery as any other PENDING request booking
(`cron-confirm-pending.ts`). Every release path detaches
`BookingRequest.heldBookingId` so a later re-quote can never reuse a released
row. A live hold is reused as-is and never re-sized: a school count change is
refused with 409 while one exists (#3412), because releasing is the shared
`cancelBooking` path with its own locks and notifications.

### INV-ADDPAY-007

An accepted-but-unpaid quote hold is **not** protected against a later reduction
of lodge capacity for its nights (owner-ratified, #1317). At the hold deadline
`cron-confirm-pending.ts` re-checks capacity for those nights under the booking
advisory lock; if capacity has since been lowered below what is booked, the
still-unpaid hold is bumped/cancelled (no charge, bumped email sent) exactly as
any other over-capacity PENDING request booking would be. The capacity-priority
rule above [INV-CAP-004] ("a later *member* booking can no longer bump an accepted-but-unpaid
quote") is unchanged — only an admin lowering the nightly capacity can reclaim an
unpaid hold. A booking let in over capacity onto the same nights is not a
reduction and never cancels it, and nor is a hut leader's bed: the job cancels
only if the lodge is too small for this booking and the others let in within
capacity (`bedsLostToCapacityCut`, ALP-1288). A booking stamped as over capacity
(`INV-LOCKOUT-042`) is set aside whole, so where one shares the nights a small cut
may keep the hold; a couple staying the night may count as one shared double bed.
Paying the hold moves it to a fully capacity-holding status and ends
this exposure.

### INV-ADDPAY-008

School and public request approval re-check per-night capacity for the FINAL
guest list, with beds held or not, before anything flips to a capacity-holding
status (#1352, #1911, #1881, #3817). Both take global `lock(1)` -> per-lodge;
held-reuse must exclude cancellation/release of the AWAITING_REVIEW booking. It
re-reads the request and hold under both locks and claims
`AWAITING_REVIEW -> CONFIRMED` (school) or `-> PENDING` (public) with a
status-guarded update; a lost claim rolls
back every guest/member/payment/audit side effect. Held-reuse asks
`checkBedsForHeldParty`, night by night: a party taking no more beds than the
lodge counts today, its hold included, goes through, though others were
overbooked, given the whole lodge, or capacity was cut. Extra beds must fit, and
none may be added under another booking's whole-lodge hold; only failing nights
are named, as capacityExceeded. That follows
[ADR-001](../exclusive-booking/decisions/ADR-001-exclusive-whole-lodge-hold.md)
owner decisions 1 and 5 (13 July 2026) (ALP-1374). A school's child-count
override is resolved by ONE
function for both moments it is applied (#3412, `resolveSchoolGuestOverride`):
the #2342 strict read, the teachers preserved, the children regenerated, the
lodge's bed count bounding the result unless beds are held, and a member link on a row the
regeneration renumbers refused (422) rather than re-targeted — that last one in
the resolver precisely because BOTH doors apply the link map positionally.
Saving a quote applies it too, and
persists the regenerated list on the request in the transaction minting the
quote, under a version/status/hold-guarded claim — so the price, the sent
breakdown, the hold and the approval read one list rather than two.

### INV-ADDPAY-009

A public/school request booking keeps the held booking's immutable concrete
lodge despite a null request lodge selector and a later default change. Held
generic and school conversions lock that lodge, re-read request and booking,
and reject explicit lodge mismatches before mutation. The booking
keeps its officer-negotiated price, flat-split across guest rows; the quote's
per-tier rates are not persisted on the booking. For accepted SCHOOL quotes
containing pending adults, naming and approval instead preserve proven accepted
per-person totals (#3794). Before school arrival, the contact confirms who is
attending (#1101): a tokenized
public page (hash-stored, rotated per reminder email) applies identity-only
name updates through the same price-preserving machinery as quoted-booking
edits, and the explicit confirmation is stored on the booking request.

The booking's owning contact is an admin decision taken where the owner is
first materialised — a capacity hold, or approval when no hold exists (#1255):
a new non-login `NON_MEMBER`/`SCHOOL` contact, or a mapping onto an existing
non-login `NON_MEMBER`/`SCHOOL` contact, which reuses that contact's Xero
contact. A booking request is never mapped onto a `canLogin:true` member. A held
request's owner stays fixed until the hold is released: an admin **Release
hold** cancels the `AWAITING_REVIEW` held booking through the shared cancel
path, freeing the beds and re-enabling the contact choice. The release
suppresses the customer "booking cancelled" email (`cancelBooking`'s
`suppressCustomerNotification` — the detach/reconcile/audit still run) and
does **not** revoke the requester's quote response token, so the admin is
warned to re-send a fresh quote after re-mapping. Releasing a hold (and
declining a held request) refuses with HTTP 409 if acceptance won the race,
including an `ACCEPTED` request whose held booking remains `AWAITING_REVIEW`,
or if the hold already converted (`cancelBooking`'s `requireRequestHold` guard,
#1406): a just-accepted booking is never cancelled and its payment links never
revoked.

### INV-ADDPAY-010

An admin decline releases the capacity hold from ANY held/editor state, not just
`VERIFIED`/`PRICED` (#1423): a decline is valid from all six states the admin
panel shows the Decline button for — `VERIFIED`, `PRICED`, `QUOTED`,
`QUOTE_SENT`, `QUERY_PENDING`, `MODIFICATION_REQUESTED`
(`DECLINABLE_BOOKING_REQUEST_STATUSES`) — and each can carry a live
`AWAITING_REVIEW` hold that the decline frees (claim-first: the `DECLINED` flip
lands before any hold release, so a wrong-state decline `409`s and never touches
the hold).

### INV-ADDPAY-011

A DECLINED request is untouchable by every other actor. In the SAME transaction
as the `DECLINED` claim, the decline retires any outstanding `SENT` quote
(`SENT` -> `SUPERSEDED`,
never the requester-cancel `CANCELLED`). Because `loadSentQuoteByToken` requires
`status === SENT`, that alone `409`s all four requester quote actions
(accept / modify / query / cancel) on a still-live link, and the pre-expiry
reminder cron, selecting only `SENT` quotes, skips it.
Acceptance and the modify/query re-status each claim the exact `SENT`
quote and `QUOTE_SENT` request under the global lock (#3415), so a late accept
or modify/query `409`s (no new booking, Payment, or PaymentLink; no
resurrection to `MODIFICATION_REQUESTED`/`QUERY_PENDING`). Approve's
`convertedBookingId` idempotency returns the one existing booking (#1232).
Per-teacher hut-leader records, when the booking's lodge ticks teachers
(#3819), are always created fresh.

Officer approval's conversion re-validates the held owner: if a mapped contact
is no longer a valid non-login contact (login enabled, archived, deactivated,
role changed), approval still succeeds with a fresh non-login contact
substituted, and a durable admin-attention audit row
(`booking_request.owner_substituted`) and an active `admin-owner-substitution`
email alert (gated by `adminXeroSyncError`, #1377) are raised post-commit. The
manual-invoice notification (Xero module off or unreadable) names the school's record
and the resolved contact's address, else the request's.

Headcount or tier changes go through the admin re-quote flow, and unconfirmed
lists inside the prompt window surface on the stuck-state dashboard. Standard
edit paths (batch modify, date change, guest add, single-guest removal, and the
modify-quote preview) refuse such bookings; the change is made by re-pricing or
a revised quote from the booking request. The one exception (#1099) is
identity-only edits: guest name fixes never run the pricing engine (stored
totals, per-guest prices and night rows are echoed back unchanged on every
booking, quoted or not), so they pass the block; quoted bookings are also exempt
from the paid-name lock.

### INV-ADDPAY-012

The paid-name lock on free-text (non-member) guest names blocks changing who a
booking is for after full payment — an unauthorised transfer/resale. It has one
narrow exemption (#1386): on an **identity-only** edit (no structural change) of
a fully-paid, non-quoted booking, an identity-preserving spelling **typo** may
be corrected. A change qualifies only when, on names normalised as trim +
lowercase + collapse-internal-whitespace: (a) neither new part is blank; (b) the
first name and last name each keep the same word/token count (a typo never adds
or removes a name part); (c) no positionally-aligned token is a whole-token
replacement — for each aligned first/last token pair, at least half of the
longer token must be preserved (edit distance × 2 &lt; max token length), which
refuses surname-family swaps like "David Ng" → "David Wu" and "Ann Ho" →
"Ann Lo" even though their overall distance is ≤ 2; and (d) the
Damerau-Levenshtein distance (adjacent transposition = 1 edit) between the
normalised full names is at most `min(2, floor(0.25 × lengthOfLongerFullName))`
— at most two edits and never more than a quarter of the longer name, distance 0
(pure case/whitespace) included. Anything else keeps the hard reject ("only
spelling corrections are allowed after payment; contact the office to change who
a booking is for"), so a same-surname given-name swap ("John Smith" →
"Jane Smith", distance 3) and a full swap ("John Smith" → "Aroha Ngata") are
refused. The rule is enforced server-side (`src/lib/guest-name-similarity.ts`,
mirrored in the modify-quote preview); it never reprices or rechecks capacity
(the identity-only price-preserving path still applies), and every allowed fix
writes a `BookingModification` audit row discriminated as `GUEST_TYPO_FIX` (with
a `paidNameTypoFix` snapshot flag) carrying old→new names, actor, and time.
Member-linked guest names remain unrenameable regardless.

### INV-ADDPAY-013

**Residual risk (accepted, audit-mitigated):** the per-token and distance bounds
above stop wider swaps, but a SINGLE-character change that keeps most of a
token is fundamentally indistinguishable from a spelling typo by string
comparison, so short one-edit substitutions such as "Kim" → "Tim", "Sam" →
"Pam", or "Rob" → "Bob" are STILL accepted after payment. This is
self-serviceable by the booking owner (`booking.memberId === actor`) on
PAID/CONFIRMED bookings and cannot be closed in code. Its only mitigation is the
`GUEST_TYPO_FIX` audit trail, which admins should periodically review for
suspicious post-payment renames.

### INV-ADDPAY-014

A price reduction against an issued-but-unpaid Xero invoice (pay-on-account,
no captured payment) is corrected for the full net delta — there is no captured
money and therefore no cancellation-policy tier to apply — via a modification
credit note against the primary invoice, which is never reissued. Consequently
the true outstanding balance on such an invoice is the current `finalPrice`
plus any billed change fee, i.e. the original total minus the modification
credit notes already issued. Cancellation must clear that true outstanding and
must not read the captured-amount mirror (`payment.amountCents`), which stays at
the original total until asynchronous Xero reconciliation folds the credit note
into `refundedAmountCents`.

### INV-ADDPAY-015

The paid-path twin of that rule: cancellation of a booking with a captured
payment computes its refundable base as
`min(amountCents − refundedAmountCents, finalPrice + changeFee) − changeFee`,
never from the raw Payment mirror alone. The paid figure is also net of open
edit hand-backs and of the cash the card plan leaves alone, a live superseded
capture's and card refunds still owed (`INV-PAY-117`, `INV-PAY-150`). Prior reductions can leave the mirror
stale (an Internet Banking invoice paid at its reduced amount, or a
penalty-window retention), and an uncapped base pays out more than the booking
is worth. The cancel preview applies the same cap so the member is never
promised more than the cancel will pay.

### INV-ADDPAY-016

A credit-settled modification reduction allocates against the payment's
captured transactions (`applyLocalRefundAllocation`) in the same transaction
that writes the `MemberCredit`, exactly as a card-settled reduction does via
the refund ledger. `refundedAmountCents` therefore reflects every settlement
method, and no ordering of edit/cancel operations may produce a different
total payout (refunds plus credits) than another ordering reaching the same
final state.

### INV-ADDPAY-017

A net-positive booking edit that mixes a price reduction with a larger
late-change fee bills Xero the SIGNED components on one supplementary invoice
(#1356): a negative price-adjustment line beside the positive fee line, so the
invoice total and the payment recorded against the Stripe clearing account
both equal the net the member was actually charged — the same net the
additional Stripe PaymentIntent captured. The negative component is never
clamped. It posts to the `hutFeeRefunds` account mapping, like every other
give-back (a club that prefers a single ledger line maps `hutFeeRefunds` to the
same code as `hutFeesIncome`); positive lines stay on `hutFeesIncome`. A
supplementary invoice exists only for a positive net; a mixed-sign edit whose
net is zero or negative settles through the modification credit-note paths,
and both the outbox enqueue and the executor refuse (skip, replay-safely)
rather than gross-bill the fee. The booking-vs-Xero repair pass applies the
same rule: it verifies supplementary invoices against the modification net and
queues missing ones with the signed components.

On the credit-note side the repair pass sizes by stored evidence
(`INV-ADDPAY-055`). The manual retry stack replays the operation's STORED
amounts first (#1354), so the retry stays deduplicable, keeps a policy-limited
credit-note settlement, and keeps the enqueue-time `queueType` that tells an
unapplied account-credit note from an invoice-applied one. Only fully-legacy
rows fall back to the signed modification record — a rebuilt supplementary
invoice keeps its reduction and a rebuilt credit note refunds the absolute net,
never the absolute price component alone.

### INV-ADDPAY-055

Split from INV-ADDPAY-017 (20 Dec 2026).

On the credit-note side the repair pass sizes by STORED evidence (#1427):
abs(net) is only an upper bound. Queue actions and the amount-evidence
expectation prefer the resolved note's own enqueue payload (oldest-first;
CANCELLED attempts rank last), whose replay rebuilds the identical
amount-embedding correlation key, so it dedups locally and within Xero's
idempotency window — then link metadata, then executed note totals, then (last
resort) a bare legacy payload. Operation evidence, object resolution, and
blocking detection are all discriminated by the queue-type hint: the immutable
`queueType` COLUMN (#1347), then the payload's own name, then the
correlation-key segment. An account-credit-note op beside the invoice-applied
note (same entityType/operationType) therefore never sizes, resolves as, blocks,
or pollutes the mismatch evidence of the invoice-applied note. A net-negative
modification positively settled by an account credit note (link role or executed
op hint) is complete as-is and produces no finding. A stored amount outside (0,
abs(net)] is ignored as inconsistent, so an over-sized note still flags against
abs(net); a wrongly-enqueued amount INSIDE the range reads as the app's recorded
decision and reports clean. When no stored evidence exists and the payment has
captured money (by aggregate status or a captured transaction row), BOTH the
missing-note queue and the missing-allocation queue become manual-review
findings instead of auto-applying abs(net), which stays only for the
no-captured-payment case (#1015). A live-but-not-retryable credit-note or
allocation operation surfaces as blocked rather than silence (a
FAILED-unretryable one says so, not "pending").

### INV-ADDPAY-018

A cancellation's card-refund debt must be durable before any external call
(#1349): the claim transaction that flips the booking to `CANCELLED` also
writes the payment-recovery operation, carrying the per-transaction refund
allocation frozen from the under-lock read. No crash point between the claim
commit and the Stripe refund may leave the debt unrecorded, and no combination
of the inline refund and the recovery cron may pay it twice — both execute the
same frozen slices, so they mint identical Stripe idempotency keys and Stripe
replays rather than repeats. The mirror of this rule is the group-cancel
settlement, which persists its per-child `refundPlan` before its Stripe refund
for the same reason.

### INV-ADDPAY-019

Xero contact resolution (`findOrCreateXeroContact` /
`createXeroContactForMember`) performs every provider call — OAuth refresh,
searches, creates, and their retry sleeps — OUTSIDE any database transaction
(#1355): concurrent duplicate creation is bounded by the member-scoped Xero
idempotency key, and only the local link write takes a SHORT advisory-locked
transaction with a re-check (first-writer-wins against a concurrent
resolver). Operation-log success is recorded post-commit only; a local-link
failure after the Xero call marks the operation FAILED, never SUCCEEDED for
rolled-back state.

### INV-ADDPAY-020

Stepped Stripe refunds settle into Xero as per-delta credit notes whose cents
must sum exactly to the payment's CASH refund total — since #2902 the
provider-backed cash evidence of INV-PAY-050, never the `refundedAmountCents`
mirror, which also counts account-credit dispositions (#1354, #2902). The
amounts billed to Xero are derived from EXECUTION-TIME state (the cash
evidence minus the sum of active covering notes), never trusted from an
enqueue-time watermark —
so operations executing out of order, replays through the retry stack (which
re-enters delta mode via the queued payload or the enqueue-time `queueType`
column), and races between enqueue and execution all converge on the same
books. Inbound reconciliation MERGES link metadata over the outbound
per-delta keys instead of replacing them; the outbox processor fails errored
operations for every queue type (keeping them replayable rather than
RUNNING-stuck dead-ends); the daily credit-reconciliation cron re-enqueues
the uncovered delta for any flagged payment so historical gaps self-heal; and
a partial unique index allows at most one ACTIVE outbox operation per
correlation key (terminal rows may repeat it). Every canonical-link maintainer is bound by the
multi-note contract too: `cleanupStaleCanonicalXeroObjectLinks` and the
reconciliation report's drift classifications never deactivate or flag a LIVE
active Stripe per-delta refund-note link as stale, mismatched, or duplicate
(#2901). The exemption is
status-aware in both directions: a note recorded VOIDED/DELETED in Xero
counts as ZERO coverage everywhere (`xero-refund-note-status.ts` is the one
home for that judgement), its still-active local mirror is stale drift that
cleanup deactivates, and active non-cancelled coverage above the cash
refund-note target is reported as its own drift class
(`overCoveredStripeRefundPayments`) because it silently suppresses every
later refund note. A non-Stripe payment keeps ONE refund note; a request's
own (`INV-PAY-118`) and per-refund notes (`INV-ADDPAY-043`, `INV-ADDPAY-047`) are outside it. A void deactivates
either mirror (`INV-ADDPAY-041`).
Operator repair: `scripts/xero-refund-note-link-repair.ts`
([runbook](../xero/ARCHITECTURE.md)).

### INV-ADDPAY-021

For `source: STRIPE` payments the local refund ledger is Stripe-truth: a
Xero writer may raise it, never lower it (#1353), clamping only Xero's figure.
Below it the writer keeps `refundedAmountCents`, logs and raises the deduped
alert, never flipping a REFUNDED/PARTIALLY_REFUNDED Stripe
payment back to SUCCEEDED: a void in Xero cannot un-refund Stripe's money, nor
a missing note hide from the missing-note detector.
Internet Banking payments (#4162): Xero is followed both ways, never below
their own transaction detail plus the corrections their links count, capped
at the stored total (#5289). Below, it keeps the floor, logs and alerts (not
while its note's create or nightly undo can run); only the nightly follow-up moves the
detail, line and total together (`INV-ADDPAY-042`).

- **A refund request's paid-back cash is not Xero's to drop** (#4215,
  `INV-PAY-118`). Its own note is outside the notes the repair sums, so the
  recount adds what each request's completed hand-back recorded
  (`COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE`), never its note
  nor the canonical note, and not one a void undid (`INV-ADDPAY-042`), so the floor never alerts
  on it and a total dropped before #4215 is raised back. Read after
  the payment row, so a completion in between loses the claim and the repair
  re-runs. The booking repair tool nets the same figure from the cash a cancellation's
  note answers (`readPaidBackRefundRequests`, #4231), and offers, for an officer to
  confirm, a request's own note its completion could not queue (no invoice
  yet): only with no note row of its own (a voided one, `INV-ADDPAY-042`) and no cancellation note at all, else a person checks
  Xero.
  Pinned by `xero-credit-note-repairs`, `xero-booking-repair` and
  `xero-bt-repair-request-cash`.
- **Below the detail, Xero is short a note** (#4230), usually refunds
  folded into one note before `INV-ADDPAY-043` and `INV-ADDPAY-047`. The alert says so; adding folded
  cash to the recount would silence it. Pinned by
  `xero-bt-recount-handbacks`.

### INV-ADDPAY-022

Cancelled-booking soft-delete may hide an operational duplicate only when it
preserves the booking row and no external money/Xero history needs to remain
operator-visible by default. Balanced internal modification deltas that net to
zero are not external financial history by themselves.

### INV-ADDPAY-030

**A soft-deleted booking is always `CANCELLED`, and stays that way** (#2674).
`Booking.deletedAt` has exactly one writer — `softDeleteCancelledBooking` in
`src/lib/booking-delete.ts`, which refuses any status other than `CANCELLED` —
nothing anywhere transitions a booking back out of `CANCELLED`, and `deletedAt`
is never cleared. Two consequences follow, and both are load-bearing:

- **A fixture carrying `deletedAt` beside a live status models a shape
  production cannot emit.** Deletion is not an orthogonal "archived" flag layered
  over any status.
- **Most booking routes refuse a deleted booking only INCIDENTALLY**, through a
  status gate that excludes `CANCELLED` rather than through any deletion check.
  Consulting `deletedAt` is not the same act as refusing on it:
  `confirm-modification-payment` POST consults it and deliberately writes anyway
  (`INV-ADDPAY-036`), and `INV-ADDPAY-031` records the same lesson about
  `send-guest-payment-link`. So "this route is safe" is not the same claim as
  "this route checks", and a change to a status rule can uncover a write nobody
  meant to expose. Any NEW booking-scoped write should carry the guard
  explicitly rather than inherit the coincidence. The per-route census of
  `src/app/api/bookings/[id]/**` is on #2674 and #2700.

### INV-ADDPAY-031

The house shape for the guard is `requested-room/options` (#2673): select
`deletedAt` beside the authority fields, return **404 uniformly for every role**
— no Full Admin exemption, because that exemption belongs to record-*viewing*
surfaces like `bookings/[id]/page.tsx` and not to writes — and place the check
**after** the authorisation check, so an unauthorised caller gets `403` either
way rather than a deleted-or-live oracle. The 404 body must be **byte-identical**
to the not-found body, so an authorised caller cannot tell a deleted booking from
one that never existed.

The ordering half is the part that is easy to get wrong, and it was wrong on one
of the four routes the census above found "consulting `deletedAt` directly".
`send-guest-payment-link` POST folded the deletion test into its not-found branch
(`if (!booking || booking.deletedAt)`) **above** its 403, so a caller with no
claim on the booking got `403` while it was live and `404` the moment an admin
deleted it — a deleted-or-live oracle on any id whose existence they could
otherwise establish. Consulting
`deletedAt` is therefore not sufficient evidence that a route follows this rule;
the ordering has to be read. Reordered in #2674 and pinned by
`src/app/api/bookings/[id]/send-guest-payment-link/__tests__/deleted-booking-ordering.test.ts`.

**The byte-identical-body half now has one named carve-out, and only that
half.** `INV-ADDPAY-034` lets five surfaces say the booking was cancelled or
removed instead. The **ordering** half — after the authorisation check, always —
has no carve-out anywhere and is what keeps the carve-out safe: every surface
that departs from the body rule still refuses a caller with no claim (`403`, or
a page's plain "not found"), so nothing is disclosed to anyone not already entitled to the record. Read the
two halves separately; a future exception to one is not an exception to the
other.

### INV-ADDPAY-032

**Superseded by INV-ADDPAY-035 and INV-ADDPAY-036 (#2700).** Both decisions were
taken in the owner's 10 Aug 2026 walkthrough and both surfaces are now closed —
the consent write refuses, the modification payment records and queues a human.
Neither remains "tracked as a decision rather than a guard". Original text kept
below, verbatim, because merged commits and closed issues cite this id.

Two write paths are known to remain reachable on a soft-deleted booking, and are
tracked separately because each needs a decision rather than a guard:

- `bookings/[id]/guests/[guestId]/consent` — **both** arms, not just one. The
  APPROVE arm is the more direct of the two: it takes the claim
  (`member-guest-consent-service.ts:426-439`) having read neither `status` nor
  `deletedAt` — the booking is loaded there only to pick a lodge lock — then
  reconciles beds and emails the booking's owner about a record the club has
  deleted. The DECLINE arm additionally records a response outside the
  transaction it rolls back.
- `bookings/[id]/confirm-modification-payment` — where refusing to record a
  payment Stripe has already captured is not self-evidently safer than recording
  it.

### INV-ADDPAY-033

**Superseded by INV-ADDPAY-034 (#2700).** Both reads now refuse a soft-deleted
booking, sharing one sentence with the consent write. Original text kept below,
verbatim — and its `cancel-preview` correction is still the authority on why
that route is not a third, which is why this stub does not repeat it.

The two unguarded read-only GETs above — `change-requests` and `refund-request` —
are tracked with them: each reads the booking on `{ memberId }` alone and returns
a deleted booking's own data to its own owner after the 403, which is a smaller
problem than a write but is still a surface the booking page itself refuses.

`cancel-preview` GET is **not** one of them, though an earlier revision of
`INV-ADDPAY-030` listed it as a third: its status gate refuses every deleted
booking with a `400` before any payload is built. Anyone acting on that earlier
figure would have gone to add a guard to a route that already refuses.

### INV-ADDPAY-034

**Five surfaces tell an entitled reader the booking was cancelled or removed
instead of answering a bare "not found", and they share ONE sentence to do it**
— `DELETED_BOOKING_MESSAGE` in `src/lib/deleted-booking-refusal.ts`. Three are
API answers (#2700, owner decision 10 Aug 2026): `guests/[guestId]/consent`
POST, `change-requests` GET and `refund-request` GET. Two are the pages an old
club email lands on (#5266, owner decision 20 Nov 2026), both rendering
`src/components/removed-booking-notice.tsx`:

- **The booking page**, for the booking's owner or a member guest on it — whom
  the page would admit if the booking were live. Role grants nothing: a Booking
  Officer or read-only admin not on the booking gets the plain `notFound()`; a
  Full Admin keeps the record view.
- **The delegate consent page**, for the consent target or the family adult the
  delegate rule accepts.

Everybody else — another member, a forwarded link, a guessed id — gets the
page's plain "not found", by the same database reads as an id that never
existed. A signed-out visitor is sent to sign in first. Deleted drafts are
hard-deleted and stay "not found" for everyone.

**Enforced** by `deleted-booking-refusal-callers.test.ts`
(no other importer of the module or the component; the sentence below each
surface's authorisation check), and by `booking-detail-entry.test.ts` and
`member-guest-delegate-page.test.ts` (identical reads and answer for "never
existed" and "removed, not yours").

**This departs from `INV-ADDPAY-031`'s byte-identical-body half on purpose**:
on all five **the sentence sits after the authorisation check**, so only
somebody already entitled to the record sees it (the guest, an accepted
delegate for them, the owner, or on the APIs an admin). The ordering half has
no exception.

What the sentence may carry, its status code, and a route with both bodies:
`INV-ADDPAY-056`.

### INV-ADDPAY-056

Split from INV-ADDPAY-034 (20 Dec 2026).

**The sentence never carries who deleted the booking, nor the booking owner's
name.**

**The status stays 404, not 410**, for every role including a Full Admin; the
record-viewing exemption on `bookings/[id]/page.tsx` belongs to the page, not
to the APIs beneath it.

**A route may carry both bodies at once, and `refund-request` does**: its POST
keeps the byte-identical `Booking not found` settled by #2674, its GET this
sentence, both after the same 403. Pinned by "answers a DIFFERENT body from the
POST on the very same deleted booking" in
`refund-request/__tests__/route-deleted-booking.test.ts`.

### INV-ADDPAY-035

**A soft-deleted booking takes no member-guest consent answer, from any role, on
either arm** (#2700, owner decision 10 Aug 2026, superseding the first bullet of
`INV-ADDPAY-032`). `respondToMemberGuestConsent` refuses with 404 and
`INV-ADDPAY-034`'s shared sentence. Nothing is recorded: no status claim, no bed
reconcile, no hosting-queue drain, no audit entry, and **no email to the booking
owner** about a record the club has deleted. The refusal lands before the
DECLINE arm's transaction is opened, so no BLOCKED response is recorded either.

**The guard is asserted TWICE and both are required.** An unlocked pre-read
produces the right answer cheaply and keeps the refusal out of the transaction;
a second read **inside** the transaction, after `pg_advisory_xact_lock(1)`, is
what makes it true. `softDeleteCancelledBooking` takes that same key, so a
deletion committing between the two reads is serialised behind the consent
transaction and seen by the locked read. Removing either one fails a named test
in `src/lib/__tests__/member-guest-consent-deleted-booking.test.ts`.

**The guard cannot live in the route.** The route's pre-read proves only that
the guest row belongs to the booking — not that the caller is the target or an
accepted delegate — so a check there would hand somebody holding a guessed pair
of ids a 404-versus-403 oracle, which `INV-ADDPAY-031`'s ordering half forbids.

**The route's uniform 403 still wins wherever it applies.** A non-existent
booking, a non-existent guest row, a guest row on another booking, an
already-answered request, and a caller who is neither target nor delegate all
keep answering the same 403 with the same body on a deleted booking as on a live
one. The new message is reachable only after all of those have passed.

### INV-ADDPAY-036

**A booking modification payment captured against an already-deleted booking is
RECORDED and queued for a person; it is never refused, and never automatically
refunded from that path** (#2700, owner decision 10 Aug 2026, superseding the
second bullet of `INV-ADDPAY-032`). Every obligation below is the rule:

- **`confirm-modification-payment` POST does not refuse.** Stripe has already
  captured by the time it is called. It is the one method on this prefix that
  consults `deletedAt` and deliberately writes anyway (`INV-ADDPAY-030`).
- **It decides from a FRESH read of `deletedAt`, not from the one it opened
  with.** The opening read precedes the live `getPaymentIntent` round trip, so
  the flag is re-read immediately before the decision, and **either** read
  seeing a deletion is enough (one writer of `deletedAt`, no restore path). The
  re-read is skipped when the first read already answered.
- **It raises an OPEN `ManualRefundTask`** (`bookingId`, `paymentId`,
  `amountCents`, `reason`, `status: OPEN`) after recording the payment and
  before the audit entry, so a human decides whether to refund. `status: OPEN`
  is written explicitly rather than inherited from the schema default. The
  raise is idempotent on the **payment intent** — matched on
  `bookingId + paymentId + this intent's reason` across every status — so a
  retry raises nothing, and the unrelated cash/manual settlement task
  `booking-cancel.ts` can hold on the same booking is never mistaken for it. A
  raise failure is logged loudly and never turned into a 500: the money IS
  recorded, and a retry takes the already-captured early return and never
  reaches the raise again.

The raise's refund fence and the deletion path: `INV-ADDPAY-057`. The
older webhook refund and the orderings that must not pay twice:
`INV-ADDPAY-058`.

History and rejected alternatives: #2700 (and #2760, #1350).

### INV-ADDPAY-057

Split from INV-ADDPAY-036 (20 Dec 2026).

Two more obligations of `INV-ADDPAY-036`'s rule:

- **The raise is fenced against a refund that already happened**, under the same
  `pg_advisory_xact_lock(1)`: it re-reads the transaction row and skips when
  nothing is held: `refundedAmountCents` covers the capture, or the status is
  `REFUNDED` (`captureRefundState`). `markPaymentIntentTransactionSucceeded`
  rewrites the status to `SUCCEEDED`, never the refunded total. A partial
  refund still raises one task, for the amount still held (#3639), proven by
  `deleted-booking-modification-payment.test.ts`.
- **The deletion path closes the window rather than only handling the fallout.**
  `softDeleteCancelledBooking` cancels the booking's in-flight PaymentIntents —
  both the base and the modification one — **after** the transaction commits,
  so no Stripe round trip happens while the global lock is held. It never
  throws, and it marks the local transaction FAILED **only** when Stripe
  confirms the cancel (on `canceled: false` the intent may have succeeded). This
  makes capture after deletion **rare**, not impossible; `INV-ADDPAY-036`'s
  OPEN `ManualRefundTask` covers that race. A cancellation that FAILS is
  **audited**, not only logged
  (`booking.delete.payment_intent_cancel.failed`, `outcome: "failure"`,
  category `payment`).

### INV-ADDPAY-058

Split from INV-ADDPAY-036 (20 Dec 2026).

**No automatic refund from `confirm-modification-payment`. A DIFFERENT and older
path can still refund: the Stripe webhook.** Since #1350 it routes an additional
payment captured on a `CANCELLED` booking through
`handleCancelledBookingAdditionalPaymentSucceeded`, which refunds it in full
automatically, and by the first clause of `INV-ADDPAY-030` a soft-deleted
booking is always `CANCELLED`. The two orderings must not pay the member twice:

- **Webhook first** — it records and refunds; the confirm endpoint then finds
  the transaction already captured, takes its early return, and raises no task.
  Since #2760 the webhook writes the record itself in that case, already
  `DISMISSED` (`INV-ADDPAY-037`), so no OPEN row exists.
- **Confirm endpoint first** — it records and raises the task; the webhook's
  refund then **closes** it as `DISMISSED` with a note, never `COMPLETED`
  (which in `manual-refund-task-resolution.ts` means an operator handed the
  money back by hand and writes the local refund allocation).
  `completedByMemberId` stays null.
- **Interleaved** — the webhook completes entirely inside the confirm route's
  own Stripe round trip, so neither guard above fires; the raise's own refund
  fence (`INV-ADDPAY-057`) covers it, which is why that fence sits inside the
  lock.

Closing a task whose subject is already resolved, or writing an
already-`DISMISSED` row, moves no money, so neither contradicts the
no-automatic-refund rule.

### INV-ADDPAY-037

**Every automatic refund of a late capture on a cancelled booking leaves a
`ManualRefundTask`, and that row is visible on the operator surface rather than
only in the database** (#2750, extended by #2760 — owner decision 10 Aug 2026).
Extended again by #2773, an **orchestrator** decision the owner has not ruled on;
reversible. The authority line under `INV-ADDPAY-039` covers every #2773 / #2774
clause in this file.

**Both late-capture handlers record it.** In `stripe-webhook-service.ts`,
`handleCancelledBookingAdditionalPaymentSucceeded` (a payment for a *change* to a
booking) and `handleCancelledBookingPaymentSucceeded` (the booking's OWN payment)
route through one epilogue, `finishAutomaticLateCaptureRefund`
(`src/lib/late-capture-record-recovery.ts`): one record writer, one `deletedAt`
re-read, one alert decision. The writer,
`recordAutomaticCancelledBookingRefundTask`, writes the row itself, already
`DISMISSED`, whenever its `OPEN`-fenced close claims nothing, for both
populations: a booking the club deleted, and one cancelled but still on file.
Only the confirm-modification-payment route raises an `OPEN` task under these
`reason` sentences, for modification intents (#3639's approval task has its
own), so on the primary path only the create arm fires.

The record's reason sentences and row obligations: `INV-ADDPAY-059`; its lock
and budget: `INV-ADDPAY-060`; the two exceptions: `INV-ADDPAY-061`; the one
notification: `INV-ADDPAY-062`; the finance card: `INV-ADDPAY-063` and
`INV-ADDPAY-064`.

**The refund is NOT gated by default. Do not gate it as a side effect of work in
this area.** The one gate is the club's own choice: owner decision 26 Sep 2026
([#3639](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3639#issuecomment-5845224249))
made treasurer approval a club setting, off by default, stated in `INV-PAY-106`.

History, measurements and rejected alternatives: #2750, #2760 and #2773 (and
#2774, #4149).

### INV-ADDPAY-059

Split from INV-ADDPAY-037 (20 Dec 2026).

Outside the two exceptions in `INV-ADDPAY-061`, every ordering on either path
leaves exactly one row: a Stripe redelivery finds the writer's own row and
creates nothing, a deletion between two deliveries resolves to the same row, and
`booking-cancel.ts`'s cash-settlement task on the same booking and payment
carries a different `reason`, so it neither blocks the create nor is mistaken
for this row.

**Four `reason` sentences, one per (capture kind, population):** "a booking
modification payment" or "the booking's own payment", "already deleted" or
"already cancelled". The sentence is stored on the row and printed on the
finance card; a primary capture never reuses the modification wording.

**The writer's obligations, none of them optional:**

- **Already `DISMISSED`, never `OPEN` and never `COMPLETED`.** No allocation is
  written, no operator is queued, and the refund's amount and timing are
  untouched.
- **Idempotent on the payment intent.** The key is
  `bookingId + paymentId + reason`, and every lookup matches all four sentences,
  both populations included (`automaticCancelledBookingRefundTaskReasons`). The
  confirm route's raise matches the same set, so a webhook-written row of either
  kind stops it raising a duplicate `OPEN` task.
- **Every `reason` sentence is frozen once written**, because `reason` is the
  idempotency key: a reworded sentence no longer matches rows already written.
  The merely-cancelled
  population has its own sentence (`cancelledBookingModificationRefundReason`)
  rather than a generalised one, and each row stores the sentence true when it
  was written.
- **Never flips an existing row.** A non-`OPEN` row — this writer's, an
  operator's dismissal, or `COMPLETED` by a human hand-back — is left exactly as
  it is, not re-dated, re-noted or duplicated.

### INV-ADDPAY-060

Split from INV-ADDPAY-037 (20 Dec 2026).

The record writer of `INV-ADDPAY-037` has a lock and a budget, neither optional:

- **Under `pg_advisory_xact_lock(1)`**: the same canonical global key the raise
  and `booking-cancel.ts` take when they create a `ManualRefundTask`, and nothing
  else, held across an `updateMany`, a `findFirst` and at most one `create`. No
  provider call happens inside it.
- **Budgeted `{ maxWait: 5_000, timeout: 10_000 }`**: not Prisma's 2s/5s
  default, against which the advisory wait counts while `assignBedRange` holds
  `lock(1)` for up to 30s, and not that 30s admin precedent, which Stripe's
  delivery timeout rules out for a webhook. It is the `lock(1)` cohort's only
  webhook-triggered participant, recorded as such in
  `docs/CONCURRENCY_AND_LOCKING.md`. Changing either number is a decision about
  which failure the club prefers, not a tuning detail.

### INV-ADDPAY-061

Split from INV-ADDPAY-037 (20 Dec 2026).

**The two exceptions**, stated in `INV-ADDPAY-037`'s family, on the card and in
`docs/guides/payments.md`:

- **An operator resolved the confirm route's `OPEN` task by hand before Stripe's
  refund landed.** That row carries the operator's note and
  `completedByMemberId`, so it matches neither the `OPEN`-fenced close nor
  `automaticallyRefundedManualRefundTaskFilter`, and the automatic refund reaches
  no card. The writer writes no second row (one `ManualRefundTask` per capture),
  the card's filter is never widened to admit actor-bearing rows (that would
  present a hand dismissal as an automatic refund), and the writer returns
  `alreadyRecorded: "hand-resolved"` and logs at **WARN** with the row's
  status. This carve-out is #2774 D1, the orchestrator's call; the owner has not
  ruled, and it is reversible. It covers a **`DISMISSED`** hand resolution; the
  **`COMPLETED`** variant is fenced by `INV-ADDPAY-039`.
- **The record write itself failing.** The delivery still writes the
  `refunded_after_cancellation` entry (`recordLost`) and the alert, then answers
  500 (#4149); a replay never refunds again, so the redelivery or the nightly
  self-heal writes the missing row once, with a
  `booking.payment.auto_refund_record_recovered` entry and the alert again. The
  writer adds `booking.payment.auto_refund_record_failed` (`severity: "critical"`,
  `outcome: "failure"`, `category: "payment"`, carrying the booking and the
  payment intent). While the row is missing that audit row is the recovery
  surface; removing it, or downgrading it to a log line, breaks this rule.

### INV-ADDPAY-062

Split from INV-ADDPAY-037 and INV-ADDPAY-038 (20 Dec 2026).

**One notification per event; do not build a second.** The epilogue sends one of
three: the auto-refund alert, naming the member, the stay, the amount, the
payment intent, that the capture was auto-refunded and that the supplementary
Xero invoice was not released — since #2773 the primary handler sends it in
place of the generic muteable mail (an orchestrator decision; see
`INV-ADDPAY-039`); the withheld-refund alert when
`INV-ADDPAY-039`'s fence fires, which returns before the ordinary path; or the
possible-double-payment alert when a hand-completion is found after the refund.
Two exceptions (#4149): a lost record re-sends the ordinary alert (#2761: a
duplicate, never a silence), and a hand-completion found only later raises the
double-payment alert after it, once. Read `INV-ADDPAY-038` before adding an
alert. No pending count reaches these rows (every one counts `status: "OPEN"`),
and #2761's owner decision left badges and the digest alone.

For the alert in `INV-ADDPAY-038`:

- **Still exactly one notification, and no badge or digest changed.** This
  replaced the previous mail on both paths; it did not join it.
  `AdminPendingCounts` and the count fixtures are untouched by design, and the
  digest keeps its explicit template allowlist, so these events are not in its
  "Payment Failures" count. The webhook still sends it fire-and-forget with a
  `.catch` that only logs; the durable record is the row plus the audit entry.
  **The `INV-ADDPAY-039` alert REPLACES this one when it fires.** A capture HELD
  for a treasurer (`INV-PAY-106`) sends its own `admin-late-capture-held` alert
  instead, ONCE per payment (claim-guarded).

### INV-ADDPAY-063

Split from INV-ADDPAY-037 (20 Dec 2026).

**The surface:**

- **`/admin/payments` renders the rows** as a read-only card beneath the
  hand-back queue, **even when no `OPEN` task exists**, bounded by `completedAt`
  to `AUTOMATIC_REFUND_NOTICE_WINDOW_DAYS`. Its copy says it covers every
  automatic refund of a late payment from the last thirty days, **names the
  hand-resolved exception in one clause**, and names the audit entry as the
  permanent record beyond that window. It must not claim more, and must not
  claim less: neither #2750's "this card does not catch every one" nor a
  booking-change scoping returns. **It groups the two populations, deleted
  first**, each group saying which it is and what to do. No row carries a **View
  booking** link; identifiers are printed as text, and **widening who may open a
  deleted booking is not an acceptable fix** without its own owner decision.
- **No controls.** The copy names the one task that may remain: if the
  **deletion** was the mistake, the booking is made again and the member charged
  again, because the refund has already gone out.

Only the card is bounded, to thirty days; the row and the
`booking.payment.refunded_after_cancellation` audit entry are permanent.

### INV-ADDPAY-064

Split from INV-ADDPAY-037 (20 Dec 2026).

- **Which rows qualify is defined once**, in
  `automaticallyRefundedManualRefundTaskFilter`, which every reader uses rather
  than restating it. It requires **both** the automatic close's note prefix
  **and** `completedByMemberId: null`, neither redundant.
- **The note prefix is stored data.** Writer and reader share the constant, and
  `deleted-booking-refund-visibility.test.ts` pins its exact bytes as a golden
  string. Changing them needs a migration that rewrites the stored notes (or a
  reader that also accepts the old prefix), in the same commit.
- **A failed read never reads as a clean slate.** The notices query is caught on
  its own, so it cannot reject the batch carrying the `OPEN` hand-back queue; the
  route answers `autoRefundedUnavailable: true` beside the empty list, and the
  surface prints a could-not-look line for that and for a whole failed load.

### INV-ADDPAY-038

**The alert for an automatically refunded late capture says what actually happened,
cannot be muted, and stays the only notification for the event** (#2761, owner
decision 10 Aug 2026, taken deliberately over the recommended badge option;
extended to both handlers by #2773 — an orchestrator decision the owner has not
ruled on; see the authority line under `INV-ADDPAY-039`). Same scope
as `INV-ADDPAY-037`: **both** late-capture handlers send this mail, and the
muteable generic `sendAdminPaymentFailureAlert` is gone from the primary
handler's path.

**It names which payment, not only which population.** A booking's own payment
has no supplementary invoice; that path credit-notes the booking's own invoice
when one exists. The capture-kind sentence is composed once
(`lateCaptureAutoRefundLeadParagraph`) and shared by the hand-built HTML and the
REQUIRED `{{lateCaptureLeadNote}}` token, so an admin's saved default cannot
describe a different capture, or a different Xero consequence, from the mail.

Four obligations: the two below, delivery and recipients (`INV-ADDPAY-065`), and
exactly one notification (`INV-ADDPAY-062`).

- **Its own template and subject, naming the money movement and which population
  it was.** `admin-late-capture-auto-refund`, subject "Payment refunded
  automatically — booking already deleted: <member>" or "… — booking already
  cancelled: <member>". The distinguishing sentence is composed once
  (`lateCaptureAutoRefundOutcomeParagraph`) and shared by the hand-built HTML and
  the `{{refundOutcomeNote}}` token, so an admin's saved default cannot describe a
  different population from the mail. `{{bookingStateLabel}}` and
  `{{refundOutcomeNote}}` are both REQUIRED tokens.
- **Its own registry entry, not a variant of `admin-payment-failure`**, so an
  override of the routine payment-failure wording cannot rewrite this notice and
  the two never share a delivery switch.

History, measurements and rejected alternatives: #2761 (and #2773).

### INV-ADDPAY-065

Split from INV-ADDPAY-038 (20 Dec 2026).

- **Delivery is not opt-in, on either mute vector.** The template is in
  `LOCKED_DELIVERY_TEMPLATE_NAMES`, so `/admin/notification-delivery-policies`
  refuses to change its mode; and it ships through `sendUnmuteableAdminAlert`,
  which reads no per-member notification preference and does not consult the
  club-wide policy row at all. The permission matrix still decides the audience:
  whoever can EDIT finance. **The recipient set cannot be silently empty:** no
  finance editors falls back to Support & System editors, and no admins at all
  falls back to the club's support address, with a warning logged whenever it
  falls past the first step and the existing undeliverable escalation recorded
  when not one recipient received it.

  **The last rung must resolve the club's OWN address, not the bootstrap
  literal:** `EmailMessageSetting.supportEmail` through
  `loadEmailMessageSettings` (stored setting first, then `config/club.json`),
  never `CLUB_SUPPORT_EMAIL` (`SAFE_DEFAULT_CONFIG.supportEmail`, the
  unconfigured-club literal, which bounces after reporting `sent`). The literal
  survives only as the guard against a blank setting and a settings read that
  throws.

  **A declared widening, not an accident:** step 2 resolves `support: edit`.
  For the built-in roles that is the Full Admins, but in a club with a custom
  role set and no finance editor a tech-support editor with no finance access
  receives the full body (the member's name, stay dates,
  refunded amount, booking id and Stripe payment-intent id). That is accepted
  deliberately and recorded in `docs/guides/notification-recipients.md`.

### INV-ADDPAY-039

**A late capture an operator has already paid back by hand is never refunded a
second time.** Before refunding, the handler looks for a `ManualRefundTask` for this
`bookingId + paymentId` and this payment intent's `reason` set whose status is
`COMPLETED`. If one exists the refund is **withheld**, a `critical` audit row is
written and the club is told the money did **not** go out, so a person reconciles it
(#2774 D2).

> **WHO DECIDED THIS — THE ORCHESTRATOR, NOT THE OWNER. This is the authority line
> every #2773 / #2774 citation in the tree points at.**
>
> Every direction attributed to **#2773** or **#2774** anywhere in this repository —
> this rule, `INV-ADDPAY-037`'s lifted scoping clause, `INV-ADDPAY-061`'s
> `DISMISSED` carve-out (#2774 D1), and `INV-ADDPAY-038`'s extension to both
> handlers — was chosen by the **orchestrator**, taking each issue's own **Recommended** option under the owner's
> standing instruction to work the backlog down. **The owner has not ruled on #2773
> or #2774.** Cite it as an orchestrator decision: attributing #2773 or #2774 to the
> owner is false, as the first version of this branch did in eighteen places
> (#2713). The #2760 and #2761 citations, dated 10 Aug 2026, are real owner
> decisions; check the thread before repeating or removing any citation of this
> kind: deleting a true one is as damaging as inventing a false one.
>
> **It is reversible**: `INV-ADDPAY-066` says how, and which part goes to the
> owner first.

What blocks, what the fence keys on and how it fails: `INV-ADDPAY-067`. The
window it does not close, and the audit rows and alert: `INV-ADDPAY-068`.

History, measurements and rejected alternatives: #2774 (and #2773, #2713).

### INV-ADDPAY-066

Split from INV-ADDPAY-039 (20 Dec 2026).

> **It is reversible.** #2774 D2 (the rule in `INV-ADDPAY-039`) is one
> read, `findCompletedHandBackForLateCapture`: drop the call and the refund goes
> out as before, with nothing to migrate. #2774 D1 is the `DISMISSED` branch of
> `recordAutomaticCancelledBookingRefundTask`. #2773 is the `captureKind` argument
> threaded from the primary handler; its `reason` sentences stay frozen, so a
> reversal stops writing them rather than editing them. **#2774 D2 is the one to
> put to the owner first**; the fence ships ahead of that answer because refunding
> a member twice is the worse failure while the question is open.

### INV-ADDPAY-067

Split from INV-ADDPAY-039 (20 Dec 2026).

**`COMPLETED` means paid.** `resolveManualRefundTask` writes
`applyLocalRefundAllocation` on, and only on, the `COMPLETED` resolution, so
Stripe's refund on top would be a **second payment for one capture**. This is
not the gating `INV-ADDPAY-037` rules out: nothing the member is owed is held
back, and the amount, timing and decision of every refund that still happens are
untouched.

**`COMPLETED` and nothing else may block.** Never simplify the check to "any
non-`OPEN` row": a `DISMISSED` row writes no allocation, so fencing on it would
leave the club holding the member's captured funds, and an `OPEN` row is the
confirm route's unanswered question, which the refund answers.

**Keyed on this capture.** The fence matches only rows carrying one of this
payment intent's four `reason` sentences, so `booking-cancel.ts`'s own task on
the same booking and payment cannot refuse a late capture's refund.

**A fence that cannot answer gives neither answer.** The read is **not** wrapped
in a catch: the rejection propagates, the handler's outer catch answers 500, the
processed-event marker is cleared, and Stripe redelivers against the same
idempotent refund keys, so a redelivery reaching a working database refunds
exactly once. The fence sits BEFORE the refund and AFTER the capture is
recorded.

**No row is written and no partial top-up is refunded on the fenced path.** The
operator's `COMPLETED` row is the record of that capture. The hand-back's amount
is carried into the audit row and the mail, but nothing computes or sends a
difference without its own owner decision.

### INV-ADDPAY-068

Split from INV-ADDPAY-039 (20 Dec 2026).

**What the fence does not close.** A hand-completion committing after the fence
read but during the Stripe refund is not caught by it. Since #5997 the
completion takes `pg_advisory_xact_lock(1)` and is refused while this refund is
reserved, but that lock is never held across a provider round trip
(`docs/CONCURRENCY_AND_LOCKING.md`), so the window only narrows. It is
**detected**: the record writer re-reads the row under the lock and returns
`existingStatus: COMPLETED`, and the caller escalates to a `critical`
`booking.payment.late_capture_double_refund_suspected` audit row and an alert
saying the member may have been paid twice.

**The audit row and the alert both say which way the money went.**

- The fenced path writes `booking.payment.late_capture_refund_withheld`
  (`severity: "critical"`, `outcome: "blocked"`), carrying the capture's amount,
  the hand-back task's id and amount, who completed it and when, and
  `refundSent: false` in the row. It must NOT write
  `booking.payment.refunded_after_cancellation`, the automatic refund's
  permanent record.
- The detected path writes
  `booking.payment.late_capture_double_refund_suspected` with `refundSent: true`.
- The alert is `admin-late-capture-hand-back-conflict`, its own registry entry
  and template with two subjects — "Automatic refund withheld — already paid back
  by hand" and "Payment may have been refunded TWICE — reconcile" — and NOT a flag
  on `admin-late-capture-auto-refund`. It is delivery-locked and unmuteable, as
  in `INV-ADDPAY-065`.
- **The direction survives an admin's subject override**: it rides as the
  `{{handBackConflictLabel}}` token, and saved copy is refused if it **drops**
  that token (`REQUIRED_SUBJECT_TEMPLATE_TOKENS`) **or states a direction beside
  it** (`FORBIDDEN_SUBJECT_PHRASES`, derived from the sender's own two labels).
  Both checks are required. A free-text subject is not claimed paraphrase-proof;
  the guarantee is the BODY, which states the direction in its heading, its
  alert box, its required `{{handBackConflictNote}}` paragraph and an explicit
  "Automatic refund sent: Yes / No" row.

### INV-ADDPAY-040

_Legacy: settles tasks raised before #4317._

- **An unpaid additional-payment request a completed financial review raised
  can always be withdrawn, and withdrawal retires every instrument it minted**
  (#3528). One service (`additional-payment-withdraw.ts`), one
  `finance:edit` route, one admin button. In order: the
  Stripe PaymentIntent is cancelled at the provider FIRST, outside any lock
  (`INV-LOCK-001`; idempotent); then,
  under the global money key, the `Payment` summary columns are zeroed behind a
  fence re-asserting the exact values retired (count 0 → 409),
  the `ADDITIONAL` row is FAILED and stamped `withdrawnAt`, and any
  `SUPPLEMENTARY_INVOICE` operation parked `WAITING_PAYMENT` on that intent is
  CANCELLED (`ADDITIONAL_ASK_WITHDRAWN`). A live intent-mint recovery
  (PENDING, PROCESSING, or a retry scheduled) REFUSES the withdrawal rather
  than being retired — one route to terminal failure (`INV-PAY-056`).
  The source task stays COMPLETED (`INV-PAY-099`); the
  `booking.additionalPayment.withdrawn` audit row records it.
- **`withdrawnAt` is the durable fact; the columns are a projection.** A
  reduction ([INV-PAY-120]) stamps it too, and so does a mark-paid reversal
  restoring a card ask, on its reversed INTERNET_BANKING cash row (#4320).
  `reconcilePaymentAggregates` derives the additional columns from the latest
  ADDITIONAL row WITHOUT a stamp, so the `payment_intent.canceled` webhook the
  cancel triggers cannot put the ask back. A FAILED row still projects as owed
  (a declined card is retried), so FAILED alone cannot mean
  withdrawn. `findEditReviewChargeRequest`, this door and the repair pass's
  `planSupplementaryInvoicePayment` (`withdrawn` outcome) read
  past it too, so no fresh invoice is parked on a cancelled intent.
- **Only a review-raised request, and only its own money** (D-3528-2): an
  ordinary price-increase ask is the price itself (`INV-PAY-047`), and so is
  the balance a review request absorbed from one it superseded
  (`carriedAskCents` > 0, `INV-PAY-098`) — both refused; the door for a wrong
  price is editing the booking. A paid request is a refund, refused. Pinned by
  `additional-payment-withdraw.test.ts`, `payment-transactions-refunds.test.ts`,
  `xero-booking-repair.test.ts`.

### INV-ADDPAY-041

- **A refund credit note Xero voided is never re-adopted as a payment's
  refund note; a reissue's key names every note whose key it could collide
  with; and on a bank transfer a void undoes the refund** (#4091, owner
  decisions). Its mirror goes inactive on any payment (`INV-ADDPAY-020`),
  status-less racing writes too, including missing mirrors (#4223),
  and no live read revives it (#4288);
  `findCanonicalPaymentRefundCreditNote`, `mayRecordAsCanonicalRefundNote` and the booking repair's field backfill
  and conflict check leave out a note a link records VOIDED or DELETED
  (`refundNoteIdSets`), so nothing writes one into
  `Payment.xeroRefundCreditNoteId`. The nightly cleanup heals a pre-#4091
  active mirror (#4161); a later event still recounts the payment (#4291).
- **Account-credit notes** too (#4347), `active` kept.
- **A refund request's own note** (`INV-PAY-118`, #4195) too: its voided
  mirror goes inactive and never covers the request. Only a person's answer
  re-raises one (`INV-ADDPAY-042`), never a retry, bar that fresh note's own; its key
  and row name the voided notes. The inbound void moves no refunded total.
- **The reissue's key** (`refundNoteKeyAfterVoidParts`, row and Xero alike).
  After a void it appends `after-void:<sorted ids>`: every
  refund note, live or voided, recorded at the key's watermark (v2) or amount
  (v1), or every note a "Paid another way" close's own rows raised once one is
  voided (v3). A figure the link lacks comes from its create row, or counts
  as matching. With no void the key is byte-identical. The create path
  refuses, recording nothing, a VOIDED/DELETED note or one another row raised.
- **Bank transfers.** Only the nightly follow-up (`INV-ADDPAY-042`) undoes
  the refund, never the inbound sync (`INV-ADDPAY-021`'s floor). **Cards**: an
  officer is asked (`INV-ADDPAY-069`). Neither note is re-raised automatically.
  Pinned by `xero-refund-note-{void-pointer,crash-window,after-void-key}`,
  `xero-voided-note-recount`, `bank-refund-void-follow-up`,
  `xero-refund-request-note-void`, `xero-canonical-refund-note-void-race`,
  `xero-{refund,account-credit}-note-stale-live-status`, `xero-voided-request-note-retry-routes`,
  `xero-sync`, `xero-booking-repair`, `xero-operation-retry`,
  `xero-operation-outbox` and `xero-hardening`.

### INV-ADDPAY-069

- **A card refund whose Xero credit note was voided waits for an officer; the
  app never replaces the note itself**
  ([#6010](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/6010),
  owner decision, 24 Dec 2026, replacing #4250's rule). Stripe proves the money
  left, so the refund stays recorded (`INV-ADDPAY-021`) and nobody is asked
  whether the member was paid.
- **What is held.** `readCardRefundVoidHold` (`card-refund-void-hold.ts`) shares
  the payment's uncovered card refunds among its voided notes, each up to its
  own amount: a taken-back "none needed" first, then newest void first,
  unreadable ones last. The rest is raised.
- **Every automatic door leaves the held part out**: the enqueue, the note's
  own run, the nightly check and its list (before its limit), the repair tool,
  and an officer's Retry (409). A run held in full closes `CANCELLED` with `skippedAwaitingOfficer`.
- **Somebody is told.** Stuck States lists each note and the nightly check
  alerts (counts and payment ids only). A note missing in Xero
  is held too, never replaced.
- **One answer, once** (`answerVoidedCardRefundNote`): a new note, one already
  made, or none needed. It moves no money and covers only the amount shown,
  never another refund. A card refund failing beside others takes
  "none needed" back: the officer is asked again. The nightly run settles one
  an older release missed.
- **Holding nothing is not being covered.** Each night a voided note is marked
  spare only when live notes cover every refund, failed ones too (a close's
  note: when the close's own do), and no reversal is pending. Nothing undoes
  that mark.
- **A "Paid another way" close's voided note** is listed, sized by its own
  record (`INV-PAY-122`), holds back that close alone, and never comes off the
  card ask.
- Bank transfers: `INV-ADDPAY-042`. `XERO_ENABLE_BANK_REFUND_VOID_WRITES` does
  not gate cards.
  Pinned by `card-refund-void-{hold,queued-note,answer}.realdb`,
  `refunds-missing-credit-notes`, `cron-credit-reconciliation`,
  `xero-booking-repair` and `xero-operation-routes`.

### INV-ADDPAY-042

- **A voided bank-transfer refund note is undone, then asked once** (#4162,
  owner decision 17 Oct 2026). Each night after #4161's heal,
  `bank-refund-void-follow-up.ts` handles voided refund notes on
  `INTERNET_BANKING` payments (`bank-refund-void-scan.ts`), a refund request's
  own too (#4391), with no heal to wait for.
- **A spare moves nothing.** Live notes plus notes resolved by hand
  (`INV-INT-025`, #4265) covering every bank hand-back leave a link marker.
- **One transaction**, `lock(1)` then Payment row: re-classify, defer while
  a create could mint, claim unique key `bank-refund-void:<payment>:<note>`,
  unwind the allocation, reverse the hand-back line and recompute from detail.
  The follow-up is a new OPEN `CANCELLED_BOOKING_HAND_BACK`, never the
  completed task reopened. A dismissed follow-up reopens within
  `INV-PAY-117`'s cap; once cancelled, only if dismissed after, within
  `INV-PAY-118`'s (ALP-1055).
- A note matches its named task, else a unique amount. For an unmatched note,
  a person picks live bank refunds on Stuck States (owner, 18 Oct 2026), one
  per refund keyed `<payment>:<note>:<line>`, until their sum reaches its
  amount; one pick if unreadable. Never match or pick a line its own live notes
  record even partly, nor undo a card refund's record.
- **No automatic Xero raise.** No email, booking event or provider call.
  Completion needs a fresh note keyed and sized on it, or a hand-made note
  checked live and tracked, never one another record tracks or an unfinished
  or hand-resolved create names (#4321, `INV-INT-028`). Undo retirement instead
  completes it with its original note and frees the key (`INV-PAY-189`).
- **A request's note** (#4391) stands for that request alone; one refund is asked about once. Its fresh note
  keeps the voided note's date; a locked period fails, never re-dated.
- **Report-only** until `XERO_ENABLE_BANK_REFUND_VOID_WRITES=true`, for the
  payment's own notes, never a request's (`mayWriteBankRefundVoid`). Undo retirement stays available.
- Pinned by `bank-refund-void-follow-up`, `bank-refund-void-scan`, `bank-refund-void-answer`,
  `refund-request-void-follow-up` and `advisory-lock-guard`.

### INV-ADDPAY-043

- **A later cancellation hand-back on a bank transfer gets its own Xero note,
  keyed and sized on its task** (#4287, owner decision 22 Oct 2026). An
  `INTERNET_BANKING` payment's first refund takes its one canonical note
  (`INV-ADDPAY-020`). A completed one is noted on its own task
  (`paidAnotherWayTaskId`, as a close is, `INV-PAY-122`) when the payment has
  that note linked or on its way (a create row PENDING, RUNNING, FAILED or
  unreadable, so equal hand-backs never dedupe into one row), or has any
  STRIPE transaction row (any status) or card refund row, or the booking has
  late-cash credit, which the refunded total never held (ALP-1117)
  (`cancellationHandBackNotedOnItsOwnRecord`). Sized from its task less its
  own notes (`readPaidAnotherWayCloseShare`), never payment-wide cash less all
  coverage.
- **Its cash counts while its refund stands.** Once a note row
  names it (any status), it - or a re-confirmed `bank-refund-void:` follow-up
  (#4315 item 2), also once a hand-made note is linked to it - is noted bank
  cash (`readPaidAnotherWayCash`), so it never squeezes a card note, less what
  a follow-up naming it took back (`INV-ADDPAY-042`): undone or dismissed, nothing.
- **No new term in the recount or coverage sum; three in the cash
  reader** (the record, its netting, a hand-made note's cover in its share).
  They count its `perDelta` link; its payload names the hand-back
  (`handBackTaskId`), so a void matches it.
- **Decided under the completion's Payment row lock** (#4217), after the
  allocation. No new advisory key.
- **Never for a historical refund.** Only the completion asks; an absorbed
  older refund stays on the #4230 deploy note's list.
- **The repair tool sums every live note** (#4328) against the cash refund
  less late captures' (`INV-PAY-110`); a difference, or an unreadable sum, is
  manual review.
- **A card refund is noted on its own record** (`INV-ADDPAY-047`).
  Pinned by `xero-bt-per-refund-notes`, `xero-bt-repair-amount-mismatch` (realdb),
  `bank-hand-back-refund-note`, `card-refund-paid-another-way-cash`,
  `manual-refund-task`, `payment-lock-before-rebuild` and
  `xero-bt-recount-handbacks`.

### INV-ADDPAY-044

- **An after-commit mint never leaves a live ask on a booking that has ended**
  (#4316, the cancelled-booking case of `INV-ADDPAY-023`). Three minters run
  after the decision to ask commits: the edit doors'
  `createModificationAdditionalPaymentIntent`, the recovery runner's replay of
  a failed mint (`processCreateAdditionalPaymentIntentOperation`) and a
  currency re-issue (`reissueAdditionalIntentInClubCurrency`). Each re-reads
  the booking twice against `ADDITIONAL_ASK_RETIRED_BOOKING_STATUSES`
  (CANCELLED, BUMPED):
  - **Before the provider call:** an ended booking is asked nothing and owes
    nothing.
  - **After the new row is written:** a cancel that committed in between could
    not see the intent. Its `CANCEL_PAYMENT_INTENT` row is queued first, on its
    own, then the ask retired with the cancel claim's own routine,
    `failOutstandingAdditionalAskInClaim`, under the `Payment` row lock, and
    cancelled now.
- **The two writers cannot both miss.** The row write and BOTH cancel claims -
  the paid path's and the never-captured branch's, which a fully REFUNDED
  payment takes - hold the `Payment` row: a cancel that held it first is seen
  by the re-read; one that took it after reads the new intent and retires it.
- **Nothing is offered.** No secret, no figure named as due, no supplementary
  invoice; a currency re-issue answers the pay door with nothing payable. A
  review charge on a CANCELLED or BUMPED booking takes its cancelled path
  (`INV-PAY-112`).
- **A failed retirement still ends.** The door's queued cancellation, if
  written, finishes it; the runner throws and retries, and its retry retires
  the ask before its settled check, then closes.
- **No new advisory key.** Home: `ended-booking-ask-guard.ts`. Pinned by
  `ended-booking-ask-mint-guard`, `payment-recovery`,
  `additional-intent-currency` and `ended-booking-ask-mint-race` (realdb).

### INV-ADDPAY-045

- **Credit released after a Xero offset is asked for once, by card.** When
  `convergeCreditNoteSpentOutsideApp` (#4251) releases credit applied to a
  booking, the booking owes that amount and nothing asked for it (#4253). Each
  release row gets one `credit_release_ask_` recovery row; the runner branch in
  `credit-release-ask.ts` is reached before the ordinary replay, which has no
  edit to size from.
- **The size is re-derived, never trusted.** The smaller of the release, what
  the ledger still shows owed and unasked (`INV-PAY-047`), and what Xero shows
  due on the booking's invoice; an unpaid ask it supersedes is carried
  (`INV-PAY-098`). Nothing owed closes the row with an audit.
- **No second invoice.** The amount already stands on the booking's invoice, so
  the row is written `hadIssuedXeroInvoice: false`.
- **It merges into an unpaid edit request** [INV-ADDPAY-052], or waits behind
  one whose invoice cannot follow it, never going terminal [INV-ADDPAY-051].
  An edit made after the release merges the two [INV-ADDPAY-048].
- **It closes, never guesses.** Cancelled, bumped, uncaptured and
  organiser-settled bookings close without an ask; an invoice not yet open in
  Xero throws and retries. A booking that ended is asked nothing
  (`INV-ADDPAY-044`).
- **Its own words and cadence** [INV-ADDPAY-048]: emailed at the next reminder
  pass, worded as credit used elsewhere (or both, once merged with an edit),
  never as a change to the stay. A reduction never nets against this request.
- **Blue/green.** Enqueueing is off until an operator sets the
  `CREDIT_RELEASE_ASK`/`WRITER` `XeroSyncCursor` row's `enabled` to `true`, after
  the previous colour has drained; the runner, recorder and closer are always on.
  The writer asks only for releases created after that moment; earlier ones
  are the backlog [INV-ADDPAY-050]. Once enabled the previous colour must not
  be rolled back to. Home: `credit-release-ask-sweep.ts`.

### INV-ADDPAY-046

- **The card payment is recorded against the booking's own invoice.** A captured
  credit-release request's own money (its amount less the ask it carried) is
  recorded in Xero as a Stripe-account payment on the booking's invoice, dated
  the day Stripe took it, never a second invoice. An edit's own money stays on
  its supplementary invoice.
- **It is a sweep.** `planCreditReleasePayments` re-derives from the ledger chain
  which captures collected credit-release money; its `CREDIT_RELEASE_PAYMENT`
  link marks a recorded payment. Timed-out or unfinished attempts are never
  repeated (`INV-INT-058`).
- **It fails closed.** An invoice not open, owing less than the card took, or an
  untraceable chain records nothing and alerts officers daily.
  Retries: hourly at most, five at most.
- **Xero paying first closes the request.** An unpaid request that carries
  nothing, or carried only earlier credit-release requests [INV-ADDPAY-049], is
  closed when Xero shows its invoice paid: the card payment is
  cancelled first (a succeeded or processing one is left), then one transaction
  under the global key fences the row and writes the money as bank cash.
- **Never the gap invoice's cash** (#4494). The #3980 gap invoice treats the
  sweep's share as taken, all of a held capture (`readCreditReleaseCaptureShare`).
  Overlap: gap invoice cents plus the sweep's share exceed the capture.
  The sweep holds and alerts where an overlapping gap may have paid,
  or cannot send (non-replayable, or queued over seven days); it waits while
  an unsent one can. Its send, Retry or PARTIAL repair records no payment on
  overlap, still naming its captures unless provably never sent.
- **No new advisory key.** Home: `credit-release-xero-payment.ts`,
  `credit-release-ask-close.ts`.
- **A recorded capture's refund raises one credit note** (#4493) on that
  invoice; a replay, none. A late capture (#4380) waits silently while
  undecided; owed a receipt, recorded as captured, unless the cancel cleared
  the invoice.

### INV-ADDPAY-047

- **A card refund on a bank transfer gets its own Xero note, keyed and sized
  on its `PaymentRefund` row** (#4312, owner decision 24 Oct 2026). On an
  `INTERNET_BANKING` payment its note names the refund (`cardRefundId`) and
  answers its amount less its own notes (`readCardRefundNoteShare`), never the
  canonical note (`INV-ADDPAY-020`). One key (`cardRefundNoteKey`) for the row
  and Xero; a `perDelta` link. Its invoice is `queueCardRefundOwnNotes`.
- **Each writer asks where it first knows the refund.** A refund request's
  approval and replay, each refund, any outcome (`replayNotingEachRefund`,
  `INV-PAY-118`); any other replay, only re-sends whose failures were
  own-noted, and late-capture refunds; `charge.refunded`, a refund it first
  records, by its metadata (`cardRefundDoorOf`); a late capture's note, per
  refund.
- **A re-send is paired with its failures only by the replay's record**
  (#4104). The replay marks the slice it sent with the refund it made
  (`madeRefundId`), compare-and-set; sized less the failures' own
  notes, the chain followed through marks (`cardRefundFailuresAnsweredBy`).
  A dashboard refund is noted in full. A re-send never enters the canonical delta: one
  recorded first is left to its row's replay, or marked on a dead row
  (`pairResendRecordedFirst`).
- **Never for a historical refund.** Only a refund Stripe made since the
  marker migration finished qualifies (`madeSinceCardRefundNoteCutover`);
  none if the marker never finished, when the approval takes the one note. An
  older one keeps its fold. The repair lists a refund the app never noted,
  and a blocking or unrecorded operation to check, and records a hand-made note;
  it never raises one (#5269).
- **No new term in a reader.** Coverage, gap, recount and the repair check
  (`INV-ADDPAY-043`) count its link; the hand-back cash reader never does. A voided one is
  never undone as a bank refund (`card-refund`, `INV-ADDPAY-042`).
- **No lock.** Enqueued outside transactions; no new advisory key.
  Pinned by `xero-bt-card-refund-notes` (realdb), `card-refund-resend-answer`,
  `card-refund-own-note-share` and `xero-bt-recount-handbacks`.

### INV-ADDPAY-048

- **A request for credit used elsewhere is emailed at once, then reminded every
  7 days, four reminders after it** (owner decision D3): days 7, 14, 21 and 28
  (`CREDIT_RELEASE_REMINDER_INTERVAL_DAYS`, `CREDIT_RELEASE_REMINDER_COUNT`
  counts reminders, never the request), so five emails at most.
  The rule reads only the one reminder stamp: a reminder is due when none has
  gone out since the request was raised, or the last is older than the start of
  the week the request is in and at least half a week old, so a paused cron
  sends one catch-up, never two back to back, and a manual re-send counts as
  that week's. The guarded claim uses the same boundary
  (`creditReleaseStampBoundary`). After the last the officers' own queues are
  the only chaser, and it does not stop at check-out; requests older than
  `CREDIT_RELEASE_CHASE_HORIZON_DAYS` are left to those queues once the stay
  has ended.
- **Why it is raised is read, never guessed.** `additionalAskCause` reads the
  newest ADDITIONAL ledger rows (the newest row plus each older row it carried):
  `edit`, `credit-release`, or `mixed`. The booking timeline, the officer panel,
  the member card's fallback line, the pre-arrival note and the request email
  (with a customised body's `{{askCauseSentence}}`) take their sentence from
  `additional-ask-cause.ts`, and none says a change
  raised the total where the request is only the released credit.
- **An edit on an unpaid release merges into ONE request** for the member
  (and a release on an unpaid edit, [INV-ADDPAY-052])
  (carried, `INV-PAY-098`), worded as both, on the edit chase until check-out
  and on this weekly chase after it (its released credit is still owed). One card payment
  is recorded against both invoices: the release's own money on the booking's
  invoice by the sweep [INV-ADDPAY-046], the edit's own on its supplementary
  invoice.
- Home: `additional-payment-chase.ts`, `additional-ask-cause.ts`.

### INV-ADDPAY-049

- **The request email can offer a bank transfer as well as card.** The club
  writes its account details in the `paymentRequest.bankTransfer.instructions`
  booking message (the app stores no account details); the email adds them with
  the booking's Xero invoice number as the payment reference. It is offered only
  where a transfer of that invoice pays exactly what is asked: a request made
  only of released credit, carried or not (`isPureCreditReleaseChain`), whose
  amount equals the invoice's open balance when the email is built. Otherwise,
  with no details, or on a request an edit was merged into, the email stays
  card-only. The offer is resolved before the reminder's stamp is claimed
  [INV-ADDPAY-051].
- **Paid by transfer closes the request.** Xero matching the transfer to the
  invoice shows it paid, and the closer ends the request, one that carried only
  earlier released credit included [INV-ADDPAY-046]. A transfer that leaves the
  invoice part-paid, or that Xero cannot match, closes and resizes nothing: the
  reminders stop and the request stays with the officers [INV-ADDPAY-051].
- Home: `credit-release-bank-transfer.ts`, `credit-release-reminder-gate.ts`.

### INV-ADDPAY-050

- **The backlog is a second switch, run in small audited batches.** Releases
  written before the writer switch was turned on are asked for only while the
  `CREDIT_RELEASE_ASK`/`BACKLOG` `XeroSyncCursor` row has `enabled` true and the
  writer is on too (`enabled`, optional `perRun`, default 5, never over 25).
  Each pass takes the oldest not yet looked at and writes one audit row naming
  the batch; no row, or anything but `true`, stops it between batches.
- **Each release is re-checked live before anyone is asked.** The runner
  re-reads the ledger and what Xero shows due on the booking's invoice, and
  closes with an audit where nothing is still owed, so a release already settled
  in Xero by hand is never asked for. A release is looked at once (its recovery
  row, inserted once), so repeating or resuming is harmless, and a pass counts
  and names only the rows it inserted: two overlapping payment cycles never
  write two batch rows for one release.
- **An operator runs it.** Set bank details first [INV-ADDPAY-049], then turn it on
  once the previous colour has drained. Home: `credit-release-ask-sweep.ts`.

### INV-ADDPAY-051

- **A released-credit request the app cannot safely chase fails closed to the
  officers** (owner decision D6). Before a reminder's stamp is claimed - by the
  cron and by an officer's re-send - `resolveCreditReleaseReminderGate` reads the
  booking's invoice with the sizing's own reader, outside every transaction, for
  any request that includes released credit. Xero showing less open than that
  credit (a part transfer), the invoice not open (paid, voided, unapproved), or
  a request it cannot match (no invoice, a definite 404, no amount due) withholds
  the automatic reminder; the re-send is refused with that reason's own words.
  Nothing is closed or resized on a part payment. Only a read with no answer
  (Xero down, a 5xx) claims nothing and leaves the reminder due.
- **A release that cannot merge into an unpaid edit request** [INV-ADDPAY-052]
  **waits as long as that takes.** Its
  recovery row goes back to the longest retry interval with the claim's attempt
  handed back (`waitPaymentRecoveryOperation`), decided before any Xero read, so
  even an unreachable Xero never runs it out of attempts; it is asked for once
  the edit is paid or withdrawn.
- **Everything the email needs is resolved before the claim**, so no failure
  between the stamp and the mailer can lose a reminder with no EmailLog row.
- **The officers are told once.** The request (or the edit it waits on) stays on
  the queues that already show unpaid money; one
  `payment.credit_release_ask.left_to_officers` audit row on the booking, written
  once per key, says why the app stopped (`release-ask-officer-signal.ts`).
- Home: `credit-release-reminder-gate.ts`, `credit-release-ask.ts`.

### INV-ADDPAY-052

- **A release on an unpaid edit request merges into ONE request** (#4491, the
  owner's 24 Oct 2026 decision on #4253, mirroring [INV-ADDPAY-048]). The
  release's mint carries the live request's balance (`INV-PAY-098`) and
  supersedes it; the supersede moves each waiting edit invoice onto the release
  request (`followSupersededAskInvoicesToCarrier`, `INV-PAY-140`). No separate
  release request is raised. The cause reads `mixed`; no bank transfer is
  offered [INV-ADDPAY-049]. A request only of released credit supersedes as
  before.
- **One card payment, each share on its own invoice, once.** Its capture
  releases the edit's invoice for the edit's own amount; the sweep records the
  released credit on the booking's invoice [INV-ADDPAY-046]; the capture's
  receipt stands down (`readCaptureRecorder`).
- **It merges only where every edit invoice can follow**
  (`decideCreditReleaseMerge`): the rows carry one another in full; each
  edit's money is on the booking's invoice (made before it, with no invoice of
  its own, a #3980 gap invoice included) or on a supplementary invoice waiting
  on the request that passes the move's own test
  (`anchorInvoicesMoveRefusal`); no other invoice names the request; never both
  kinds of billing. Otherwise it waits [INV-ADDPAY-051], the officers' note
  saying why, and is asked for alone once the edit is paid or withdrawn.
- **Decided twice, before the Stripe mint and on the claim's store under the
  `Payment` row lock**, beside the sizing fence: a change in between throws and
  the row retries; a lost claim supersedes and moves nothing. No new lock or
  advisory key. Home: `credit-release-merge.ts`, `credit-release-ask.ts`.

### INV-ADDPAY-053

- **A booking may be settled by a deposit that is less than its worth** (#5008,
  owner decisions of 11 Nov 2026). The rest is one request with cause
  `balance` and a due date. It holds its beds, is chased on dates set by the due
  date, can be paid once by card or recorded once by an officer, is retired by
  cancellation, and is never shown as fully paid while it is owing.
- **Stored where the cause already lives.** The request is an `ADDITIONAL`
  `PaymentTransaction` with reason `deposit_balance`, no instrument, and its
  due date in `balanceDueOn`, a club calendar date from today to check-in
  (`INV-DATE-010`, `INV-DATE-019`). No booking status, enum value or `Payment`
  column is added.
- **Settled through the one settlement body.** `settleBookingByDeposit`
  is a sibling of Record manual payment: the same locks, refusals, capacity
  check and PAID claim. The deposit is the officer's
  cash receipt (R08); the request posts nothing (R25). Received plus credit plus
  the balance equals the worth [INV-PAY-047]. It refuses a deposit of nothing or
  of all that is owing, a due date in the past or after check-in, a moved worth,
  and a booking with a request already open. Record manual payment's reversal
  refuses a deposit-settled booking.
- **Part paid is derived, never stored**: `bookingPartPaid`
  (`src/lib/deposit-balance.ts`) says what is owing and by when. Rows of more than
  one cause in one request read `mixed` and keep the balance's due date.
- **Chased only by its own schedule**: 14 and 3 days before the due date and
  the day after it (`balanceReminderSchedule`). The edit and credit-release
  chase, and the officer's re-send, select no request that carries a balance.
- **Nothing writes one yet; paying, chasing and retiring it are later
  releases**: an older release would word it as an edit, so no caller exists.

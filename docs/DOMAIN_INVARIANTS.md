# Domain Invariants

These are non-negotiable business and technical rules for AlpineClubBookingsNZ.
Future reviews and issues should cite this file when proposing changes.

This file is the **index**. The rules themselves live in one file per domain
under [`docs/invariants/`](invariants/), each carrying a permanent `INV-*` id.
Every id defined anywhere in that directory appears below with a one-line
description, so you can find the right file without opening more than one.

## How to use this index

1. Find the row in the routing table whose "read it when you are changing…"
   matches your change, and open that file.
2. Or, if you already hold an id (from a code comment, a test name, a lint
   message or a review), find it in the tables further down: each `##` section
   lists every id in that domain with what it covers.
3. Cite ids, never line numbers. `INV-CAP-021` stays valid; a line number does
   not.

| File under `docs/invariants/` | Prefixes | Read it when you are changing… |
| --- | --- | --- |
| [`public-content.md`](invariants/public-content.md) | `INV-PUB` | public fee/policy page content, named lodge tokens, gallery image copies, a member page's tab title and headings |
| [`money.md`](invariants/money.md) | `INV-MONEY` | anything holding cents: fee authorities, whole-lodge pricing, promo caps, subscription charges, or the Xero invoice identity behind them |
| [`booking-dates-and-capacity.md`](invariants/booking-dates-and-capacity.md) | `INV-DATE`, `INV-CAP`, plus `INV-LIFE-062` | what day it is, who is present, how many beds, which bed, custodian bed holds |
| [`payment-and-settlement.md`](invariants/payment-and-settlement.md) | `INV-PAY` | taking, clearing, crediting or refunding money |
| [`member-guest-consent.md`](invariants/member-guest-consent.md) | `INV-GUEST` | a member bringing a member as a guest, and consent to do so |
| [`booking-modifications.md`](invariants/booking-modifications.md) | `INV-MOD` | editing an existing booking's dates, party or price |
| [`adult-member-hosting.md`](invariants/adult-member-hosting.md) | `INV-HOST` | who may host whom, and what strands cover |
| [`booking-requests.md`](invariants/booking-requests.md) | `INV-REQ` | booking-request officer notes, the member's own request area, and correcting a request before conversion |
| [`subscription-lockout-pricing.md`](invariants/subscription-lockout-pricing.md) | `INV-LOCKOUT` | lapsed-subscription pricing, admin date overrides, retroactive creates, withheld email |
| [`booking-policy-exceptions.md`](invariants/booking-policy-exceptions.md) | `INV-EXCEPT` | policy-exception requests and officer decisions on them |
| [`additional-payment-chasing.md`](invariants/additional-payment-chasing.md) | `INV-ADDPAY` | an outstanding additional payment, quote/request holds, refund settlement |
| [`analytics-and-privacy.md`](invariants/analytics-and-privacy.md) | `INV-PRIV` | analytics loading, the consent banner, the public Analytics preferences control, the analytics route policy, what leaves this application for Google, what personal data may appear in a log, the audit `category` a writer records and who may therefore read the row |
| [`membership-lifecycle.md`](invariants/membership-lifecycle.md) | `INV-LIFE` (except `INV-LIFE-062`) | applications and nomination, cancellation, archive and deletion, roles and the admin lock-out guards, seasonal membership type and age tier, family groups, partner and parent/dependant links, email inheritance, inductions, member merge |
| [`integrations.md`](invariants/integrations.md) | `INV-INT` | webhooks, cron idempotency, provider callbacks, Xero member grouping |
| [`operations.md`](invariants/operations.md) | `INV-OPS`, `INV-LOCK` | raw SQL, advisory or row locking, which lock tier a writer takes, deployment, dropping a column, changing what a value already stored in a column means (an audit `category`, a status string) so the rows already written no longer match the code, what may be used as test input, mocking a money seam in a test that asserts money |
| [`product-configuration.md`](invariants/product-configuration.md) | `INV-CONFIG` | adding a value or feature a club could answer differently, a new setting existing deployments will not have, or a default an upgrade must fall back to |
| [`single-source-of-truth.md`](invariants/single-source-of-truth.md) | `INV-SSOT` | adding a constant, helper, formatter, type, validation rule or config value a second place will need; comparing two values; putting a default on a parameter that resolves an environment or configuration authority; or writing a guard, census or ratchet that claims to cross-check another one |
| [`authentication.md`](invariants/authentication.md) | `INV-AUTH` | password sign-in, the per-account password throttle, what a refused or throttled sign-in answers, the breach-list check on a chosen password, the maximum session age |
| [`mcp-connections.md`](invariants/mcp-connections.md) | `INV-MCP` | AI app (MCP) connections: who may connect, the OAuth flow, the connection lifecycle, the action catalogue and its route census, the loopback dispatcher, their audit rows |

Three supporting files sit beside them: the full id scheme in
[`SCHEME.md`](invariants/SCHEME.md); the word-budget register of approved
exceptions and migration debt in [`WORD_BUDGETS.md`](invariants/WORD_BUDGETS.md);
and the imperfections found during the restructure and deliberately not fixed
in it, in [`_FOLLOW_UPS.md`](invariants/_FOLLOW_UPS.md).

## How IDs work

The full rules are in [`SCHEME.md`](invariants/SCHEME.md). The
operative ones:

- **Form.** `INV-<PREFIX>-<NNN>`, where `<NNN>` is exactly three digits from
  `001` — `INV-CAP-021`, `INV-MONEY-004`. A prefix names a durable area of the
  system and lives in exactly one file; a file may hold more than one prefix.
- **Permanent.** An id that has merged to `main` is **never renumbered, never
  reused and never deleted**. A superseded rule keeps its heading and gains a
  status line; a retired one keeps its heading and gains a reason. A rule that
  moves to another file keeps its id, and this index is authoritative for
  id → file.
- **Allocating a new one.** Pick the domain from the routing table, then the
  file. Take `max(existing number in that prefix) + 1` from the tables below.
  Put the block where a reader would look for it in the file — usually *not* at
  the end — and add its row here in file order. Number order and file order
  diverge immediately, and that is intended.
- **Citing.** Prefer the id, optionally as an anchor:
  `[INV-CAP-021](invariants/booking-dates-and-capacity.md#inv-cap-021)`.

## Public authoritative content

What the public site is allowed to publish, the image copies a gallery serves, and a
member page's outline and title.
File: [`invariants/public-content.md`](invariants/public-content.md). Prefix
`INV-PUB`.

| ID | Covers |
| --- | --- |
| `INV-PUB-001` | Fee/policy PageContent blocks are enabled and server-rendered; tokens alone publish nothing |
| `INV-PUB-002` | Public fees use current effective-dated schedules; joining fees resolve from `JoiningFee` only |
| `INV-PUB-003` | A named lodge token resolves one active lodge or nothing |
| `INV-PUB-004` | `{{data-hosting}}` publishes only the two typed hosting values, escaped, or fallback |
| `INV-PUB-005` | Galleries serve current, smaller copies made at upload; originals kept |
| `INV-PUB-006` | Member pages: own tab title, one h1; CardTitles declare a level |

## Money

How money is represented and where a price comes from.
File: [`invariants/money.md`](invariants/money.md). Prefix `INV-MONEY`.

| ID | Covers |
| --- | --- |
| `INV-MONEY-001` | Store and calculate money as integer cents |
| `INV-MONEY-002` | Annual and joining fee authorities: cents, non-overlapping windows per type/tier |
| `INV-MONEY-003` | Do not introduce floating point money arithmetic |
| `INV-MONEY-004` | Whole-lodge approval price: manual override, else officer flat rate, else per-guest |
| `INV-MONEY-005` | A promo use means a delivered benefit; caps count those rows |
| `INV-MONEY-023` | Cap checks take the promo row lock, then re-read the counter |
| `INV-MONEY-024` | A reprice narrows promo coverage and protects existing beneficiaries; it never refuses |
| `INV-MONEY-025` | A cap check excluding a booking subtracts that booking's own allocation rows |
| `INV-MONEY-026` | TRAP: the in-memory allocation list is not benefit-filtered; filter it yourself |
| `INV-MONEY-027` | A `SET_PRICE` application netting to exactly zero counts as no use |
| `INV-MONEY-028` | Each stored guest-night price records its origin; edits value every usable row |
| `INV-MONEY-029` | Promo adjustment rows reconcile to the promo total; unknown is never zero |
| `INV-MONEY-030` | Stored money readers preserve current amounts and record their source |
| `INV-MONEY-031` | Stored booking totals carry a derived reconciliation state |
| `INV-MONEY-032` | A booking's money ledger is append-only, written through one door |
| `INV-MONEY-033` | Every ledger posting carries an idempotency key; a repeat posts nothing |
| `INV-MONEY-034` | Settlement lines converge from payment rows where the mirror is derived |
| `INV-MONEY-035` | Every booking credit row and hand-back posts one line, in its writer |
| `INV-MONEY-036` | Edits post per-night lines or none; closures record a share once |
| `INV-MONEY-037` | Ledger projections proved per booking; the gate opens on exact agreement |
| `INV-MONEY-038` | Several codes price through one orchestrator, booker's order, staying guests |
| `INV-MONEY-039` | A night carries at most one code; the earliest code claims it |
| `INV-MONEY-040` | One promotion line per promo code in Xero, edits and emails |
| `INV-MONEY-006` | Refunds, credits, Stripe and Xero amounts reconcile back to cent-based ledger records |
| `INV-MONEY-007` | Admin adjustments need audit, approval, and a visible business reason |
| `INV-MONEY-008` | A confirmed subscription charge is immutable; only delivery, status, Xero metadata advance |
| `INV-MONEY-009` | An annual fee's components sum to its total; one line each |
| `INV-MONEY-010` | Each `MemberSubscription` is covered by at most one charge; confirmation is idempotent |
| `INV-MONEY-011` | `PER_MEMBER` bills the member, `PER_FAMILY` one explicit recipient, `NO_INVOICE` zero cents |
| `INV-MONEY-012` | Club `familyBillingMode` decides whether family billing exists; stale schedules raise exceptions |
| `INV-MONEY-013` | A multi-family member's per-family fee bills only via their admin-chosen billing family |
| `INV-MONEY-014` | One family/type/membership-year tuple carries at most one durable charge |
| `INV-MONEY-046` | Subscription category is a second billing axis, independent of membership type |
| `INV-MONEY-015` | Approval stands when billing setup is incomplete; billing records a visible exception |
| `INV-MONEY-016` | Membership type governs liability, including archived role defaults; role grants no exemption |
| `INV-MONEY-017` | Paid-up: liability rule, PAID row or no-invoice cover; nomination stricter |
| `INV-MONEY-018` | Manual subscription mark-paid is cash-only, never clobbered; a Xero link reclaims authority |
| `INV-MONEY-019` | Opt-in item-code look-through detects paid subscriptions from every fee-schedule component code |
| `INV-MONEY-020` | Look-through on: subscription-invoice selection strong-first, settled, earliest; off keeps first-match |
| `INV-MONEY-021` | Xero invoice identity persists before email; adoption needs exact AUTHORISED match |
| `INV-MONEY-022` | At most one joining-fee invoice per member; conflicts surface, never adopted |
| `INV-MONEY-041` | Member journals commit complete balanced batches with exact reversals |
| `INV-MONEY-042` | Sealed journals reject later legs; accounts and source identities persist |
| `INV-MONEY-043` | Money lines, credit links and group settlements refuse booking deletion |
| `INV-MONEY-044` | Booking doors post their legacy charge lines into the journal once |
| `INV-MONEY-045` | Bank-transfer charges post at binding; confirmation links, never recharges |
| `INV-MONEY-047` | Cash writers post exact receipts; collection is a separate capped application |
| `INV-MONEY-048` | Card refund debts post at their doors; slices reserve before Stripe |
| `INV-MONEY-049` | Bank and cash hand-backs post debt and payment; censuses check them |
| `INV-MONEY-050` | Caps C1–C4 refuse by code; cash trims, reservations stop before Stripe |
| `INV-MONEY-051` | A birthday that starts liability bills the remaining whole months |
| `INV-MONEY-052` | A dearer age tier raises one top-up for the difference |
| `INV-MONEY-053` | A cheaper age tier credits the invoice or the member, never both |
| `INV-MONEY-054` | Each credit lot is one member liability, never below zero |
| `INV-MONEY-055` | A credit restore is a new lot linked to its applications |
| `INV-MONEY-056` | Stripe fees and payouts post once, by balance transaction id |
| `INV-MONEY-057` | Organiser cash is one receipt, never another payment by each child |
| `INV-MONEY-058` | Organiser refunds are each joiner's own debt, funded from its share |
| `INV-MONEY-059` | Two live invoices on one season stay known; an officer is told |
| `INV-MONEY-060` | Subscription charges and joining fees post once; a void posts nothing |
| `INV-MONEY-061` | Subscription payments, closes and reductions: what each may post |
| `INV-MONEY-062` | A voided bill's debt clears while another invoice covers everyone on it |
| `INV-MONEY-063` | A joining fee has one row, one debt, one live Xero invoice |
| `INV-MONEY-064` | Billing preview points out a Xero invoice the app did not count |

## Booking Dates And Capacity

What a lodge night is, who is present on a day, how many beds a lodge has, and
which bed a guest gets.
File:
[`invariants/booking-dates-and-capacity.md`](invariants/booking-dates-and-capacity.md).
Prefixes `INV-DATE`, `INV-CAP`. The same file also holds `INV-LIFE-062`, the
custodian bed hold, re-homed from membership lifecycle by #2706: it keeps its
number and prefix, and it is listed at the end of the table below.

| ID | Covers |
| --- | --- |
| `INV-DATE-001` | The stay boundary is stated once here; reference it, never restate it |
| `INV-DATE-002` | Night N runs midday NZ date N to midday N+1 |
| `INV-DATE-003` | A stay is `[checkIn, checkOut)` expanded to nights; explicit `BookingGuestNight` rows override |
| `INV-DATE-004` | Presence on day D: morning from the previous night, evening from D |
| `INV-DATE-005` | Two helper families — night model for resources, operational-day for people |
| `INV-DATE-020` | One expander turns a stay into nights; its envelope branch stays half-open |
| `INV-DATE-021` | Kiosk attendance is one current state per stay, re-read per segment |
| `INV-DATE-022` | SQL stay filters are coarse; kiosk writes decide over night rows |
| `INV-DATE-031` | A hut-leader night is covered only when its leader is staying |
| `INV-DATE-006` | The lobby wall is deliberately mixed, on its own fenced path |
| `INV-DATE-023` | The lobby wall's night count is derived independently of what it shows |
| `INV-DATE-007` | Departing lodge A and arriving at lodge B same date is legal |
| `INV-DATE-008` | Zero-night bookings expand to no nights and every route refuses them |
| `INV-DATE-009` | Six areas sit deliberately outside the boundary and must not be aligned |
| `INV-DATE-030` | Hut-leader rows claim only stayed nights; sign-in runs `[start-1, end+1]` |
| `INV-DATE-010` | `@db.Date` holds a club calendar date; UTC midnight is encoding only |
| `INV-DATE-011` | Lodge bookings use NZ date-only nights, not arbitrary timestamps |
| `INV-DATE-012` | `BookingGuest.stayStart`/`stayEnd` are date-only occupancy in the envelope |
| `INV-DATE-013` | Compare date columns only against date-only values, never a raw clock |
| `INV-DATE-024` | `Member.dateOfBirth` is a UTC-midnight calendar day; never local-midnight or instant comparison |
| `INV-DATE-025` | Club-local wall time may be missing or doubled; three probes resolve |
| `INV-DATE-026` | Calendar-day columns are `@db.Date`; Prisma bounds against them are UTC midnight |
| `INV-DATE-019` | Ask the club's calendar for "today", never the UTC clock |
| `INV-DATE-027` | Never truncate a `DateTime` to its UTC day; census the call graph |
| `INV-DATE-028` | Days added to a document date are calendar days via `addDaysDateOnly` |
| `INV-DATE-014` | Client-side a lodge night is an NZ `yyyy-MM-dd` string, end to end |
| `INV-DATE-015` | Rendering has one seam, `@/lib/club-time`; bare `toLocale*`, unzoned `Intl`, `date-fns` lint-blocked |
| `INV-DATE-029` | Naming the environment zone is lint-blocked; escape-hatch ceilings are tight, only fall |
| `INV-DATE-016` | The long spelled-out date shape is reserved for named member-facing surfaces |
| `INV-DATE-017` | Two check-out boundaries coexist: completion `<` today, queues `<=` today |
| `INV-DATE-018` | Base Reports uses lodge nights, one positive cohort, cents-exact allocation |
| `INV-CAP-001` | Capacity is per lodge; no path may sum beds across lodges |
| `INV-CAP-039` | Screens reviewing or paying for a booking name its own lodge |
| `INV-CAP-002` | `lodgeId` is NOT NULL on six tables via a default-lodge column default |
| `INV-CAP-003` | `getLodgeCapacityStatus` resolves capacity; an explicit capacity caps beds |
| `INV-CAP-004` | `capacityHoldingBookingFilter()` decides which bookings consume beds |
| `INV-CAP-005` | A split guest portion always settles or is notified, never stranded |
| `INV-CAP-006` | Bed-allocation eligibility is a status-only superset of capacity-holding |
| `INV-CAP-032` | Every guest-creating path writes the canonical `BookingGuestNight` set, half-open and cents-exact |
| `INV-CAP-035` | Guest-night backfill: windowed deploy; repair stored nights before invoice refresh |
| `INV-CAP-007` | Auto-allocated stays are room-continuous per booking, with bounded fallback |
| `INV-CAP-008` | Allocation preferences are per lodge and advisory, never safety overrides |
| `INV-CAP-009` | Automated placement never mixes one party's minors with another's adult; manual warns |
| `INV-CAP-010` | DOUBLE: two confirmed partners; breaking that precondition sweeps future shared rows |
| `INV-CAP-030` | Member merge sweeps only future shared bed-nights its validity re-check refuses |
| `INV-CAP-031` | Shared doubles: placement rule, planner keys, DB caps, partner-shared headroom |
| `INV-CAP-036` | A shared double losing its primary auto-promotes the survivor, audited |
| `INV-CAP-037` | At most one live payment link per booking; never both settle |
| `INV-CAP-038` | A whole-lodge hold excludes custodian-held bed-nights; the reverse asks, then amends atomically |
| `INV-CAP-040` | An import claims beds under the lodge lock, never overbooks |
| `INV-CAP-041` | A waitlist position is read from the live queue, never stored |
| `INV-CAP-042` | A lapsed offer's place goes on down the queue |
| `INV-CAP-043` | An offer's window runs from the email that tells the member |
| `INV-CAP-044` | A late waitlist offer covers only the nights left |
| `INV-CAP-045` | A passed night starts one offer pass per lodge a day |
| `INV-CAP-046` | No waitlist offer the lodge's own rules would refuse |
| `INV-CAP-047` | A rule blocking a waitlist offer is emailed once |
| `INV-CAP-048` | A waitlist offer's notification stores identity and read state only |
| `INV-CAP-011` | Waitlisted and offered bookings hold no capacity until confirmed |
| `INV-CAP-012` | A waitlist offer reprices at current rates and states what is payable |
| `INV-CAP-013` | A member is present on only one live booking per lodge night |
| `INV-CAP-014` | A member on another's booking may remove only their own place |
| `INV-CAP-015` | The person-night 409 payload is scoped to what the requester may see |
| `INV-CAP-016` | That 409 is flow-neutral; only the wizard adds "choose different dates" |
| `INV-CAP-017` | The person-night guard is app-level, lock-ordered and race-free by design |
| `INV-CAP-018` | A member holds at most one group-join roster row per group |
| `INV-CAP-019` | Draft, pending, waitlist, recovery and review states need repair paths |
| `INV-CAP-020` | Provisional-child cancellation is claim-guarded against the hold cron |
| `INV-CAP-021` | An exclusive whole-lodge hold blocks a night at zero beds, unbypassable |
| `INV-CAP-022` | A held booking owns no `BedAllocation` rows on any path |
| `INV-CAP-023` | A held booking's nights are unattributed, non-displaceable planner occupancy |
| `INV-CAP-024` | The requested-room lock follows approved rows, not the exclusive hold |
| `INV-CAP-025` | Approving beds is always scoped; an unselected approval is refused |
| `INV-CAP-026` | The requested-room lock is two-way; move and reviewed removal re-open it |
| `INV-CAP-027` | Allocation moves keep their nights, require review, commit atomically |
| `INV-CAP-028` | Destructive removal is preview-bound, digest-checked, and never replans |
| `INV-CAP-029` | A range assignment writes all or nothing and audits itself exactly once |
| `INV-CAP-033` | No bed choice without a concrete lodge; club-wide boards are read-only |
| `INV-CAP-034` | Bookings name their lodge; create refuses to default; member always shown |
| `INV-LIFE-062` | A hut-leader assignment may hold one bed: custodian occupancy, inclusive night semantics |

## Payment And Settlement

How money is taken, cleared, credited and refunded.
File:
[`invariants/payment-and-settlement.md`](invariants/payment-and-settlement.md).
Prefix `INV-PAY`.

| ID | Covers |
| --- | --- |
| `INV-PAY-001` | Manual mark-paid provenance for booking payments, and the predicate that reads it |
| `INV-PAY-038` | Mark-paid is a sibling entry into the one settlement body |
| `INV-PAY-039` | Mark-paid never calls Xero, and is refused on any Xero evidence |
| `INV-PAY-040` | A capacity failure refuses the mark-paid and records nothing |
| `INV-PAY-041` | Invoice minting is fenced at enqueue, at settle, and in the handler |
| `INV-PAY-042` | Inbound Xero PAID on a manually settled booking is raised, never ignored |
| `INV-PAY-043` | The recorded settler is kept; every other capture is refunded |
| `INV-PAY-138` | A superseded card capture never settles its booking |
| `INV-PAY-102` | Card then bank: every card door fenced; inbound raises the conflict |
| `INV-PAY-044` | Manually settled cancellation yields a durable `ManualRefundTask`, never a card refund |
| `INV-PAY-045` | Reversal is permitted only while nothing has happened it could not undo |
| `INV-PAY-046` | An outstanding upward-modification delta is asked about, never silently absorbed or dropped |
| `INV-PAY-058` | Not-covered settle spares one intent; captured payments refused at read |
| `INV-PAY-047` | Ledger mirror, net of refunds and change fee: collected, credited, or owed |
| `INV-PAY-048` | A stored unconsumed credit election is cleared, recorded and reported, never stranded |
| `INV-PAY-049` | Both directions are audited with the acting admin and the previous status |
| `INV-PAY-050` | Xero Stripe refund notes cover provider-backed cash evidence, never the refunded-amount mirror |
| `INV-PAY-103` | A card refund adds only newly recorded money, through one writer |
| `INV-PAY-051` | Legacy: an unpriceable edit held the money as one review task |
| `INV-PAY-052` | A replacement SetupIntent retires the previous card; a retired card stays retired |
| `INV-PAY-073` | Minting a replacement clears the card; a succeeded intent is not proof |
| `INV-PAY-074` | The card stamp is row-guarded; a cancelled SetupIntent leaves the row alone |
| `INV-PAY-075` | The form still shows when the cron would find nothing to charge |
| `INV-PAY-053` | Off-session charging needs SetupIntent provenance, decided in one place |
| `INV-PAY-076` | No charge claim writes the card column; a captured charge does |
| `INV-PAY-077` | A SetupIntent id on a legacy row does not prove its card |
| `INV-PAY-054` | An unusable saved card is terminal for the cron; escalated once |
| `INV-PAY-078` | A terminal card is detached at Stripe, then cleared from every row |
| `INV-PAY-079` | The ledger derivation never restores a retired card or its pointer |
| `INV-PAY-080` | A terminal card is escalated exactly once, by construction |
| `INV-PAY-055` | One charge attempt is one durable ledger row with its own key |
| `INV-PAY-081` | One attempt is one PRIMARY row; metadata converges on one builder |
| `INV-PAY-082` | An unresolved attempt is replayed; its row never nulls the intent pointer |
| `INV-PAY-083` | A definite Stripe failure ends the attempt; an ambiguous one keeps it |
| `INV-PAY-084` | A pre-cutover shared-key charge is recognised by reason and taken over |
| `INV-PAY-085` | An attempt on a replaced card is ended; its intent is cancelled |
| `INV-PAY-086` | Captured money on any PRIMARY row refuses a new attempt; INV-PAY-054 ordering |
| `INV-PAY-087` | The refusal alert is capped and anchored; an expected INV-PAY-053 card copy |
| `INV-PAY-088` | Stripe's answer is recorded on the attempt row, forward only |
| `INV-PAY-089` | A key is only re-sent in Stripe's window; lost answers adopted exactly |
| `INV-PAY-090` | The pre-charge sweep excludes attempt rows by the key prefix |
| `INV-PAY-056` | A payment recovery becomes terminally failed in exactly one place |
| `INV-PAY-091` | Terminality is an argument, not a re-derivation; the write is fenced |
| `INV-PAY-092` | FAILED is two readings of one column; the reader says which |
| `INV-PAY-057` | A dead additional-payment recovery withdraws the ask it left standing |
| `INV-PAY-093` | Withdrawal fires at the last failure; it never writes off the debt |
| `INV-PAY-094` | It withdraws the ask only when a duplicate genuinely exists |
| `INV-PAY-095` | The cancel is idempotent and never throws; its reason states abandonment |
| `INV-PAY-067` | Legacy: one review task per parked edit, carrying every strand |
| `INV-PAY-060` | Settled occurrences never suppress the next; stored prices are not proof |
| `INV-PAY-068` | A completion at zero is refused; the refusal names the way out |
| `INV-PAY-096` | A share mid-send for its invoice becomes a dismiss-only queue item |
| `INV-PAY-097` | One withheld share is one item; a credit-only completion records no refund |
| `INV-PAY-061` | Confirmed amounts settle through an existing path, chosen at completion |
| `INV-PAY-113` | A credit-paid share is applied credit given back, once |
| `INV-PAY-115` | A cancellation tiers applied credit capped at what the booking is worth |
| `INV-PAY-069` | Completions record their direction; charging re-enters the additional-payment path |
| `INV-PAY-062` | One booking edit raises one charge request, derived from settled shares |
| `INV-PAY-098` | A replacement ask carries the unpaid balance it retires, and records it |
| `INV-PAY-112` | One edit's charge request is raised by one run at a time |
| `INV-PAY-099` | A dismissed money task can be reopened, except a retired edit review |
| `INV-PAY-100` | Work-item grain follows the moved strands; the lead absorbs the settlement |
| `INV-PAY-101` | Refund documents name the method from the settlement decision, never the source |
| `INV-PAY-116` | Invoice-correction and officer-chosen cash notes have their own wordings |
| `INV-PAY-117` | A by-hand edit refund raises one officer refund task |
| `INV-PAY-118` | An approved appeal's non-card part raises one officer refund task |
| `INV-PAY-119` | Owed is worth less credit, from one home; invoice bills the fee |
| `INV-PAY-120` | A reduction first cancels or shrinks the unpaid card ask |
| `INV-PAY-121` | An unpaid card refund is owed until paid or closed another way |
| `INV-PAY-122` | A paid-another-way close records a hand-back and ends the refund |
| `INV-PAY-124` | An organiser's Internet Banking group cancel raises one repay task |
| `INV-PAY-125` | A bank transfer settles at its invoice's cash, never silently kept |
| `INV-PAY-126` | An invoice correction refunds nothing, except against a stored-figure receipt |
| `INV-PAY-111` | A refund note's own operation completes only with its payment or skip |
| `INV-PAY-070` | Xero leg bills the total on one invoice per edit, anchor-locked |
| `INV-PAY-063` | Recorded shortfalls are billed on a second invoice; sent or officer-marked only |
| `INV-PAY-071` | Both shortfall endings audited with opposite instructions; repair reads settled shares |
| `INV-PAY-064` | Recovery replays close debt only when the ask exists; edit-time answer |
| `INV-PAY-072` | Repair pass dates the primary invoice from operation history; unrequested shares traced |
| `INV-PAY-065` | Card refunds cap before claiming, task-keyed; anchor is the original edit |
| `INV-PAY-066` | Edit fence for pre-#4317 reviews retired (#4344 C2); three DB constraints |
| `INV-PAY-002` | Account credit is consumed only at `PAYMENT_PENDING`; a draft election spends nothing |
| `INV-PAY-003` | The edit path writes an election only onto DRAFT, AWAITING_REVIEW and PAYMENT_PENDING |
| `INV-PAY-004` | Members edit own drafts; draft edits move no money or capacity |
| `INV-PAY-005` | The credit election is consumed by a guarded claim, never a read-then-write |
| `INV-PAY-006` | A stored election is clamped at confirmation, never refused; shortfall reported |
| `INV-PAY-007` | Nothing left to pay settles at $0 inside the pay transaction |
| `INV-PAY-008` | A $0 waitlist confirm always ends movable; four coded outcomes |
| `INV-PAY-009` | No settled booking carries a stored credit election; every settlement clears it |
| `INV-PAY-010` | A clear is reported only where the member lost something |
| `INV-PAY-011` | Neither report quotes the elected figure; the live balance is read |
| `INV-PAY-012` | The public payment link refuses a booking carrying an election |
| `INV-PAY-013` | Stripe and Internet Banking/Xero settlement paths must remain distinct |
| `INV-PAY-014` | Stripe paths own PaymentIntents, SetupIntents, refunds, webhooks and recovery operations |
| `INV-PAY-015` | Internet Banking bookings issue Xero invoices and reconcile through Xero state |
| `INV-PAY-016` | Internet Banking defaults are non-holding and no-cutoff; an enabled hold releases idempotently |
| `INV-PAY-017` | Hold-expiry release and its allocated invoice-clearing note commit in one transaction |
| `INV-PAY-107` | An expired hold with money against its invoice is kept, not released |
| `INV-PAY-108` | A part payment under review is never handed back or credited twice |
| `INV-PAY-018` | Cancelling never rewrites captured-payment truth; "captured" is decided on ledger evidence |
| `INV-PAY-019` | Applied credit is conserved across every cancellation branch; restore is structurally idempotent |
| `INV-PAY-106` | Nothing later re-decides what a cancellation settled: late Stripe notice, repair tool |
| `INV-PAY-110` | A late capture a treasurer keeps is invoiced and paid in Xero |
| `INV-PAY-020` | A confirmation reconciles against the member's statement: total minus credit equals settled |
| `INV-PAY-021` | An unpaid confirmation defers to the invoice and promises nothing about it |
| `INV-PAY-022` | Unpaid confirmation with applied credit states the netting, from the ledger |
| `INV-PAY-059` | Netted figure is not the allocation gate; pay the smaller |
| `INV-PAY-023` | Applied credit reduces Internet Banking invoices by allocating existing floating credit notes |
| `INV-PAY-127` | Credit lots are used oldest first, ties by lower id |
| `INV-PAY-024` | Applied credit also reduces the card charge; intent mints effective amount |
| `INV-PAY-025` | Payment on a cancelled booking's stale invoice needs cash evidence before crediting |
| `INV-PAY-184` | Cash after a cancel that settled an earlier transfer is owed once |
| `INV-PAY-188` | A closed late-transfer task stands only for the payments it recorded |
| `INV-PAY-026` | The same cash-evidence rule gates Internet Banking settlement on both inbound surfaces |
| `INV-PAY-027` | Payment, refund and credit operations are idempotent across retries, replays and reruns |
| `INV-PAY-028` | The Stripe webhook dedup claim is a processing lease, not "seen" |
| `INV-PAY-029` | A FAILED Stripe payment keeps its WAITING_PAYMENT Xero op for 24h |
| `INV-PAY-104` | Waiting invoice retired only when the pay door closes; captures never silent |
| `INV-PAY-030` | External provider side effects require clear retry and idempotency behaviour |
| `INV-PAY-128` | Card refunds Stripe refuses, or fails after accepting, stay owed |
| `INV-PAY-129` | A cancel's card refund shortfall is split: bank transfer, or check first |
| `INV-PAY-130` | No other card refund door closes or says refunded on a refusal |
| `INV-PAY-131` | The cancel preview quotes the card only what its plan carries |
| `INV-PAY-132` | No intent ledger-row write lowers a captured status |
| `INV-PAY-133` | Ledger rows order by createdAt, then insertionSeq |
| `INV-PAY-134` | A cancel's card refund is recorded once, by the close making it |
| `INV-PAY-135` | A capacity race's unrefunded rest is a hand-back task to check |
| `INV-PAY-136` | An edit racing the primary invoice create is refused or measured |
| `INV-PAY-137` | An IB organiser-paid joiner's refund goes to the organiser, on its mirror |
| `INV-PAY-139` | A change capture nothing else records is recorded once, against its invoice |
| `INV-PAY-191` | Carried money reaches the first invoice or its gap, whoever collected it |
| `INV-PAY-183` | A supplementary invoice's retry bills what it was queued to bill |
| `INV-PAY-140` | A superseded card change's waiting invoice follows the carrying request |
| `INV-PAY-141` | A card refund's reversal keeps its bank-paid closes and shortfalls |
| `INV-PAY-142` | A refund failing after a Paid another way close is held |
| `INV-PAY-143` | An unminted approved whole-lodge booking reprices as unpaid |
| `INV-PAY-144` | A kept change capture is recorded by the document its evidence names |
| `INV-PAY-145` | Recovery holds on outside-app refunds, and plan-less superseded on another door's |
| `INV-PAY-146` | Edit card refunds freeze allocation before Stripe and preserve replay keys |
| `INV-PAY-147` | Refund slice evidence prevents replay after Stripe forgets idempotency keys |
| `INV-PAY-148` | Organiser bank-transfer edit invoices, unpaid-first netting and historical repair |
| `INV-PAY-149` | A dead card refund closes with nothing owed or retries its card |
| `INV-PAY-150` | Cancels, reviews, hand closes leave superseded captures to their refund |
| `INV-PAY-151` | Paid another way reverses a covered failed card refund |
| `INV-PAY-152` | Cancellation credit events commit with the credit they describe |
| `INV-PAY-153` | Stuck States settles dead group organiser card refunds |
| `INV-PAY-154` | A disputed capture is never refunded or credited |
| `INV-PAY-155` | The inbound recount takes each failed-later card refund off once |
| `INV-PAY-156` | Stuck States signals name their records with the count's filter |
| `INV-PAY-157` | Lost dispute cents close a payment's hand-backs once, oldest first |
| `INV-PAY-158` | A saved-card claim is marked durably and recovered when stranded |
| `INV-PAY-159` | Cash cover is read from cash records by one reader |
| `INV-PAY-160` | An edit refunds a card only where Stripe holds a record |
| `INV-PAY-161` | An imported paid booking is settled manually in its creating transaction |
| `INV-PAY-162` | An opening-credit file posts once, from one approval; reversal needs it unspent |
| `INV-PAY-163` | An unlinked Internet Banking increase is asked, billed on the primary invoice |
| `INV-PAY-164` | A batch reversal takes back only imported bookings nobody touched |
| `INV-PAY-165` | An imported booking's refund may be given as credit, by an officer |
| `INV-PAY-166` | The booking money censuses run nightly, read-only; each disagreement alerts once |
| `INV-PAY-167` | Overpayment-backed credit is allocated at spend, handed back at restore |
| `INV-PAY-168` | A refused overpayment spend or return stops for finance, flagged |
| `INV-PAY-169` | A dead card refund no button settles gets a written developer repair |
| `INV-PAY-170` | A linked Internet Banking increase's invoice follows; its number is emailed |
| `INV-PAY-171` | An edit hand-back with no Stripe record closes by Mark paid back |
| `INV-PAY-172` | An operator retires a refund note Xero cannot find, as a void |
| `INV-PAY-173` | An overpayment becomes credit by two-person approval, capped, noteless |
| `INV-PAY-174` | Member's own money credit is one app-created Xero overpayment |
| `INV-PAY-175` | A bank or cash hand-back's Dismiss asks why and records it |
| `INV-PAY-176` | One live answer per Stripe dashboard refund; automatic ones told, undoable |
| `INV-PAY-177` | The booking narrative says paid only where the cash cover does |
| `INV-PAY-178` | Capacity-race decision scope and late-capture refunds over owed cash |
| `INV-PAY-179` | A late capture's retried card note counts once; a voided one none |
| `INV-PAY-180` | A note that stops counting puts excess bank-transfer money to an officer |
| `INV-PAY-182` | One press of a create button makes at most one booking |
| `INV-PAY-185` | A card debt refunded twice is owed once, or held |
| `INV-PAY-186` | A card refund the payment's other refunds already cover is held |
| `INV-PAY-187` | A grant's duplicate clears by ordinary or named deduction, or approved mark |
| `INV-PAY-189` | Finance undoes a mistaken refund-note retirement without another payout or note |
| `INV-PAY-190` | An officer's answer sends only what a hand-made refund left owed |
| `INV-PAY-192` | A refund only its Xero note records counts once |
| `INV-PAY-193` | A payment that finds the lodge full tells member and officers once |
| `INV-PAY-194` | A cancelled booking is invoiced only for money or credit it settled |
| `INV-PAY-196` | A refund a credit note may repeat is held until answered |
| `INV-PAY-197` | An old whole-group refund is divided by booking value |
| `INV-PAY-031` | Organiser-pays settlement applies only if payment matches the settleable children |
| `INV-PAY-032` | Group children confirmed before payment have a reaper releasing beds and notifying |
| `INV-PAY-033` | Reverted group children end terminally: a second reap window cancels once |
| `INV-PAY-034` | Organiser-cancel cleanup is re-drivable; the frozen per-child refund plan is never recomputed |
| `INV-PAY-035` | Organiser cancellation is a durable settlement fence, written under `lock(1)` first |
| `INV-PAY-036` | Each group-cancel child's refund credit-note enqueue commits inside that child's cancel transaction |
| `INV-PAY-037` | Failed settlement refunds stay durably owed; no child mirror applies twice |
| `INV-PAY-114` | An organiser child's refund: one recorded Stripe refund from the combined payment |
| `INV-PAY-195` | A joiner's refund comes out of its own group card payment |
| `INV-PAY-123` | An organiser-card child's appeal refunds from the combined payment |
| `INV-PAY-105` | Group settlements stay bound to their emailed invoice until paid or voided |
| `INV-PAY-181` | Settling a group never replaces an unread, processing or taken card payment |
| `INV-PAY-109` | Joiners a paid organiser bill does not cover pay for themselves |

## Member-Guest Consent

When a member added as somebody else's guest must be asked first, and what each
answer is recorded as.
File:
[`invariants/member-guest-consent.md`](invariants/member-guest-consent.md).
Prefix `INV-GUEST`.

| ID | Covers |
| --- | --- |
| `INV-GUEST-001` | Member-guest consent state lives in five `BookingGuest` columns, not a side table |
| `INV-GUEST-002` | MG1 shipped those columns inert; MG2 turns them on behind `memberGuests` |
| `INV-GUEST-003` | An approved stay extends without re-asking, and declining can be refused |
| `INV-GUEST-004` | `NULL` is not `CONFIRMED`: null means consent was never needed |
| `INV-GUEST-005` | A consent never solicited is recorded as such; `consentRequestedAt` is the discriminator |
| `INV-GUEST-006` | A `DECLINED` row must name who declined; an unattributed decline is broken |
| `INV-GUEST-007` | Who answered is audited separately from who was asked, in one column |
| `INV-GUEST-008` | Nobody answers for a member who can sign in; delegates gated |
| `INV-GUEST-009` | Delegate answers are emailed to the member; no money or links |
| `INV-GUEST-010` | A `PENDING` row holds the bed until `consentExpiresAt`; no expiry is illegal |
| `INV-GUEST-011` | Consent is not transitive across bookings; copies become admin assignments |
| `INV-GUEST-012` | A merged-away member's guest rows keep their consent; the survivor inherits it |
| `INV-GUEST-013` | A pending guest is not operationally present, via one explicit `OR` |
| `INV-GUEST-014` | Pending guests hold beds and person-nights; capacity never filters on consent |
| `INV-GUEST-015` | A data-subject export is not operational and includes the member's pending rows |
| `INV-GUEST-016` | MG4: edit path, admin parity, request pipeline; no address in URLs |
| `INV-GUEST-017` | Exactly eight column shapes are legal, and the table lists them |
| `INV-GUEST-018` | That table is generated from the code table by a test |
| `INV-GUEST-019` | Own dependants leave the guest split at create, edit and exception doors |
| `INV-GUEST-020` | Family is judged before any beyond-family member is resolved |
| `INV-GUEST-021` | A waitlist offer accepted at another lodge asks agreed members again |

## Booking Modifications

Editing an existing booking — and, under the same source heading, the policies a
booking is held to: adult-member hosting, booking requests, subscription-lockout
pricing, policy exceptions and additional-payment chasing. Those live in their
own files, listed below in turn.

### Modification rules

File:
[`invariants/booking-modifications.md`](invariants/booking-modifications.md).
Prefix `INV-MOD`.

| ID | Covers |
| --- | --- |
| `INV-MOD-001` | Booking changes never desynchronise guests, money, Xero, beds, audit or waitlist |
| `INV-MOD-002` | Deltas, credits, refunds and additional payments stay traceable to booking and modification |
| `INV-MOD-003` | A modification increase whose Stripe intent fails transiently is never lost silently |
| `INV-MOD-004` | Guest stay ranges sit inside the envelope; outside ranges auto-expand it |
| `INV-MOD-005` | Nightly prices lock at booking time; only changed guests and nights reprice |
| `INV-MOD-006` | Every edit path passes the default group discount; locked nights win |
| `INV-MOD-026` | One club switch, one chokepoint: whether later-added nights earn group discount |
| `INV-MOD-027` | Officers may rate a non-member-rate guest as a partner lodge's member |
| `INV-MOD-029` | Eligibility is a rate question; a member owing a subscription is excluded |
| `INV-MOD-030` | The tick is withheld under every lockout mode; settle the subscription |
| `INV-MOD-031` | Eligibility tests `NON_MEMBER_RATE` exactly, never merely not `MEMBER_RATE` |
| `INV-MOD-032` | The flag records the rate charged; `isMember` is never written |
| `INV-MOD-033` | Election-only edits are exempt from the quote-priced edit block |
| `INV-MOD-034` | The election is an end state; changed guests' locked nights clear |
| `INV-MOD-035` | Admin-only and lodge-required; refused on mid-stay and parking edits |
| `INV-MOD-007` | Hut nightly rates key on membership type and optional age tier |
| `INV-MOD-008` | An unpaid member repriced under `NON_MEMBER_PRICING` is `NON_MEMBER_DEFAULT`, not forced |
| `INV-MOD-009` | Membership, not the subscription, gates member-only promotions; a repriced member stays eligible |
| `INV-MOD-010` | Priced guests store a rate-type snapshot; kept locked nights stay stale |
| `INV-MOD-011` | Reductions settle within the cancellation tier, credit-paid ones as applied credit |
| `INV-MOD-012` | Pre-payment reduction below applied credit refunds the over-consumed slice under lock |
| `INV-MOD-013` | A modification parked to AWAITING_REVIEW refunds no credit, auto-pays nothing until released |
| `INV-MOD-014` | Xero deallocation commits the clamp offset and outbox op together, member-credit-locked |
| `INV-MOD-015` | After verification, superseded allocation links give way to Xero's real ids |
| `INV-MOD-016` | Deallocation retries resume checkpointed ids; allocated credit reads `MemberCreditNoteAllocation`, not stamps |
| `INV-MOD-017` | Legacy stamped applications are repaired under the lock before any use |
| `INV-MOD-018` | Every modification path applies the same lifecycle transitions, whichever endpoint changed it |
| `INV-MOD-019` | Self-service edits obey the date-window policy; in-progress stays extend future nights only |
| `INV-MOD-025` | In-progress edits price held nights, sell only new ones; never negative |
| `INV-MOD-020` | Minimum stay is the first exception-foundation consumer; only two soft reason codes |
| `INV-MOD-021` | A frozen violation explains a refusal, never authorises one; server-side stops |
| `INV-MOD-022` | The admin exemption is not one predicate, and is stated per path |
| `INV-MOD-023` | Advisory surfaces report the same facts and gate nothing; nothing persisted |
| `INV-MOD-024` | Minimum-stay policy administration is versioned; a stale version is refused, not overwritten |
| `INV-MOD-028` | `valueStrandNights`: stored rows, else even split, always summing to guest total |
| `INV-MOD-036` | Legacy: settling an older review may fill a blank, on four conditions |
| `INV-MOD-037` | Legacy: the optional repair, and four things it does not repair |
| `INV-MOD-038` | Legacy: three consumers read a re-based total; none restates a bill |
| `INV-MOD-039` | Superseded for edits and re-bases; the grain test survives in a census |
| `INV-MOD-040` | An edit writes valued amounts again; estimate sources still prohibited |
| `INV-MOD-041` | Every edit door prices; the open-review fence is retired |
| `INV-MOD-042` | No door parks or freezes money; promotion changes are applied |
| `INV-MOD-043` | The in-progress promo notice is built even where nothing calls for it |
| `INV-MOD-044` | The five edit doors, each priced from stored data |
| `INV-MOD-045` | Legacy: an edit now re-writes a blank; two repair acts |
| `INV-MOD-046` | Legacy: the second act re-apportions within a fixed total |
| `INV-MOD-047` | It binds every night-price writer, not only the five edit doors |
| `INV-MOD-048` | Two writers sit outside this rule; neither values a historical night |
| `INV-MOD-049` | Legacy: a member may pay the pre-edit price during an older review |
| `INV-MOD-050` | A placeholder link lands whole; an other-club tick is honoured |
| `INV-MOD-051` | Nothing is left of parked-for-good; negative rows stay unvalued |
| `INV-MOD-052` | Where each door's automatic pricing is pinned |
| `INV-MOD-053` | Where the removal's pricing and the legacy second act are pinned |
| `INV-MOD-054` | Legacy: where the settle-time repair is pinned |
| `INV-MOD-055` | Legacy: closing a parked review re-bases the booking from valued strands |
| `INV-MOD-056` | Operation-grain provenance: kept for the census; edits and re-bases value nights |
| `INV-MOD-057` | Cancellable statuses have one home; member doors read a named subset |
| `INV-MOD-058` | An edit stores its delta as lines; every reader reads those rows |
| `INV-MOD-059` | A guest's dietary value is seeded once, then carried by identity |
| `INV-MOD-060` | An ordinary price ask's door and replay send one Stripe request |
| `INV-MOD-061` | An edit's card refund and its replay send one Stripe request |
| `INV-MOD-062` | An edit settles only the figures its preview showed |
| `INV-MOD-063` | An officer's work-party correction prices a started stay whole |
| `INV-MOD-064` | A reduction settles only the refund and credit split previewed |
| `INV-MOD-065` | Booking a stay that owes nothing once it waits for nobody |

### Adult-member hosting

Whether a non-member guest-night must overlap an adult member who is actually
staying, and what happens when that cover is taken away.
File:
[`invariants/adult-member-hosting.md`](invariants/adult-member-hosting.md).
Prefix `INV-HOST`.

| ID | Covers |
| --- | --- |
| `INV-HOST-001` | Non-member guest-nights may be required to overlap a staying adult member |
| `INV-HOST-002` | One policy row per scope; `scopeKey` pinned; every write versioned |
| `INV-HOST-003` | A lodge row replaces the club default; unidentifiable scope is refused |
| `INV-HOST-004` | Hosts: active, unarchived ADULT members on a guest row that night |
| `INV-HOST-005` | Nights come from sparse `BookingGuestNight` rows; older rows use the envelope |
| `INV-HOST-006` | A #738 split booking borrows its same-member sibling's adults as host-only participants |
| `INV-HOST-007` | Borrowing is symmetric; every mutation reconciles the booking and live siblings |
| `INV-HOST-008` | Under `ADMIN_REVIEW_REQUIRED`: a review in its own `Booking` columns, never blocking check-in |
| `INV-HOST-009` | Admin exemption is per path; only reasoned on-behalf creates open APPROVED |
| `INV-HOST-010` | Re-evaluation is idempotent and runs on every path changing a party |
| `INV-HOST-011` | #2364 stops at configuration, evaluator and seams; request state is #2365 |
| `INV-HOST-012` | The policy is two independent dimensions — consequence and host scope — resolved separately |
| `INV-HOST-013` | Three consequences: `DISABLED`, `ADMIN_REVIEW_REQUIRED`, and `ENFORCED`, which refuses the booking |
| `INV-HOST-014` | `INHERIT` is lodge-only for the consequence; host-scope columns move together |
| `INV-HOST-015` | Two scopes only: same booking and same owner; wider two removed |
| `INV-HOST-016` | The built-in default is same-booking only, which makes the upgrade a no-op |
| `INV-HOST-017` | Enabled scopes are OR-ed per night; every non-member guest-night must be covered |
| `INV-HOST-018` | An active policy with no scope enabled is refused, never permissive |
| `INV-HOST-019` | Host identities are never disclosed to the booking owner |
| `INV-HOST-020` | School and organisation approvals are review-only; member whole-lodge approval is not exempt |
| `INV-HOST-021` | A reasoned explicit admin decision is an approval, even under `ENFORCED` |
| `INV-HOST-022` | Officer queue consequence comes from the frozen violation, not live policy |
| `INV-HOST-023` | Same-owner coverage reuses every same-booking definition, adding only host location |
| `INV-HOST-024` | Cross-booking strand checks need same-owner scope; own-booking seams still queue under `ENFORCED` |
| `INV-HOST-025` | A member's own-booking change is refused when it would strand another |
| `INV-HOST-026` | Refusal gated on ACTOR: non-owners allowed through, escalated, told nothing |
| `INV-HOST-027` | "Newly" uncovered is the test, compared on the shared material-identity key |
| `INV-HOST-028` | Authorised officers confirm, are allowed and escalated, against a versioned digest |
| `INV-HOST-029` | Changing one person's standing enqueues the check owed, under ordered locks |
| `INV-HOST-030` | Every confirming path re-reads the facts at confirmation; census proves it |
| `INV-HOST-031` | Coverage and member merge share one ordered per-owner advisory-lock handshake |
| `INV-HOST-032` | An incident opens only for an accepted booking: confirmed active attendance |
| `INV-HOST-033` | One active incident per booking; owner notification is lease-fenced, at-least-once delivery |
| `INV-HOST-034` | Resolution is one of four recorded causes, never inferred from absence |
| `INV-HOST-035` | Three resolutions close in the changing transaction; `COVERAGE_RESTORED` via post-commit drain |
| `INV-HOST-036` | The queue is at-least-once; database effects idempotent, email has a stated ambiguity |
| `INV-HOST-037` | Officer queue sits above the admin bookings list; no separate acknowledgement |
| `INV-HOST-038` | Inline drain covers the booking just written; the cron drains everything |
| `INV-HOST-039` | Every path that can enqueue must also drain, asserted tree-wide by census |
| `INV-HOST-040` | Dependent reads have an ordered, logged ceiling of their own |
| `INV-HOST-041` | System cancellations re-check supervision through a seam that can never refuse |
| `INV-HOST-042` | The fan-out-skipping mode gate reads every related booking's lodge |
| `INV-HOST-043` | Group identity is the organiser/join columns, never parentBookingId or container status |
| `INV-HOST-044` | Group Trip hosts are host-only, deduplicated against narrower scopes, own ceiling |
| `INV-HOST-045` | Kiosk cover-source display derives from the canonical snapshot only |
| `INV-HOST-046` | Stranding another account's Group Trip booking allows the change, escalates, discloses nothing |
| `INV-HOST-047` | Third optional scope, appended never reordered, off until a club enables it |
| `INV-HOST-048` | Outside the all-or-none CHECK; NULL on a decided row means off |
| `INV-HOST-049` | Same-owner dependent fan-out reads the vacated window; items carry dependents' nights |
| `INV-HOST-050` | Never refuse a change the member cannot make; linked move offered |
| `INV-HOST-051` | Linked move is atomic, settles once; both change fees unless disabled |
| `INV-HOST-052` | Declined linked moves record their own cause, registered a release early |
| `INV-HOST-053` | Re-evaluation explanations belong to their booking; explained causes never overwritten |
| `INV-HOST-054` | Children need an adult every night: a club choice, lodge override |
| `INV-HOST-055` | Children's rule: any agreed adult on the party, night by night |
| `INV-HOST-056` | Only new gaps open a review; approvals cover the nights shown |
| `INV-HOST-057` | Whose edit a leaver or linked move is; the officer's card |
| `INV-HOST-058` | Children's rule asked again before a booking is confirmed or charged |
| `INV-HOST-059` | An invited adult's yes clears or shrinks a waiting review |
| `INV-HOST-060` | Joining a group with a child's night and no adult |
| `INV-HOST-061` | Approving a request with a child's night and no adult |
| `INV-HOST-062` | Whose age the children's rule goes by for a linked guest |

### Booking requests

File:
[`invariants/booking-requests.md`](invariants/booking-requests.md). Prefix
`INV-REQ`.

| ID | Covers |
| --- | --- |
| `INV-REQ-001` | An officer's decision carries two notes; which audience reads which is table-wide |
| `INV-REQ-002` | `adminNotes` is member-visible, on both request tables and both request kinds |
| `INV-REQ-003` | `internalNotes` is never member-visible, on either table or either kind |
| `INV-REQ-004` | Four structural properties hold that boundary, so no call site remembers |
| `INV-REQ-005` | Private notes never substitute for member-facing ones; drafts kept per request |
| `INV-REQ-006` | An expand-only nullable column; an older decision reads as "none" |
| `INV-REQ-007` | The member's projection states only facts: ledger capacity, conflicts reported, no promises |
| `INV-REQ-008` | A correction re-opens the request; an accepted quote refuses it outright |
| `INV-REQ-009` | A corrected school name is stored only against the confirmed record |
| `INV-REQ-010` | A corrected request never keeps beds held for its old shape |
| `INV-REQ-011` | A request names a structured change; officers enter guests atomically |
| `INV-REQ-012` | A range repeating a guest's own dates keeps their nights |
| `INV-REQ-013` | An officer applies a missed promo to a finished stay |

### Subscription-lockout pricing, admin date overrides and member-facing email

File:
[`invariants/subscription-lockout-pricing.md`](invariants/subscription-lockout-pricing.md).
Prefix `INV-LOCKOUT`.

| ID | Covers |
| --- | --- |
| `INV-LOCKOUT-001` | Unpaid member: non-member rates, told why, and a paid-up adult required |
| `INV-LOCKOUT-002` | Three rules on one predicate: reprice, paid-up adult present, member-facing sentences |
| `INV-LOCKOUT-003` | `MembershipLockoutSettings.mode` picks `NO_BLOCK`, `HARD_BLOCK` or `NON_MEMBER_PRICING`, alone |
| `INV-LOCKOUT-004` | Independent booking failures report together: both codes, one exception review |
| `INV-LOCKOUT-005` | Two migrations, one deploy: expand adds `mode`, contract backfills and drops `enabled` |
| `INV-LOCKOUT-006` | The legacy mapping lives in the migration, not in a read-time fallback |
| `INV-LOCKOUT-007` | The drop is a windowed migration: the previous release reads `enabled` |
| `INV-LOCKOUT-008` | Bundle-format compatibility outlives the column; the legacy key maps to its mode |
| `INV-LOCKOUT-009` | Mode resolved once per request, handed to gates and pricing alike |
| `INV-LOCKOUT-010` | Failed mode reads fail the request, never quietly charging member rates |
| `INV-LOCKOUT-011` | The financial-year reseed is gated on the Xero module, not the mode |
| `INV-LOCKOUT-012` | Only refusals are mode-gated; unpaid-member-guest lookups still run for the privacy rule |
| `INV-LOCKOUT-013` | Six mode-gated refusal sites: the five routes plus the modify apply path |
| `INV-LOCKOUT-069` | Payment path has no subscription gate; locked-out members pay on-behalf bookings |
| `INV-LOCKOUT-070` | Two non-payment edges of that journey: 72-hour draft clock, $0 draft |
| `INV-LOCKOUT-014` | Paid-up-adult rule applies on removals too; consent decline or expiry exempt |
| `INV-LOCKOUT-015` | Waitlist is the sixth money path: offer states why, confirm re-checks |
| `INV-LOCKOUT-016` | D-12 reads the real consent column everywhere; pending invites never count |
| `INV-LOCKOUT-017` | Xero line narrates the RATE from the snapshot, not the flag |
| `INV-LOCKOUT-018` | Reprice happens at the single pricing gate, not at write paths |
| `INV-LOCKOUT-019` | The paid-up-adult rule has two triggers: somebody repriced, or an unfinancial owner |
| `INV-LOCKOUT-020` | Both triggers share one owing test; owner joins the facts batch |
| `INV-LOCKOUT-021` | Why the owner trigger exists, and why it is gentler than `HARD_BLOCK` |
| `INV-LOCKOUT-022` | The requirement stays scoped; it never newly refuses bookings unrelated to subscriptions |
| `INV-LOCKOUT-023` | Rate notice follows the reprice, never describing an uncharged price |
| `INV-LOCKOUT-024` | Cross-lodge waitlist promotion is the seventh money path and reached none |
| `INV-LOCKOUT-025` | Both waitlist paths append one shared "kept your place" sentence |
| `INV-LOCKOUT-026` | Every write path passes the owner; call-site census proves it |
| `INV-LOCKOUT-027` | Missing paid-up adult: 409 with HOLD and override door, counts only |
| `INV-LOCKOUT-028` | The frozen violation is unchanged; the member-facing response is audience-scoped on removals |
| `INV-LOCKOUT-029` | Violations name their nights; owner arm falls back to the envelope |
| `INV-LOCKOUT-030` | Repriced members stop counting as hosts; their own nights stay covered |
| `INV-LOCKOUT-031` | `NON_MEMBER_PRICING` is a relaxation with exactly two narrow exceptions, both stated |
| `INV-LOCKOUT-032` | Both land on a reviewable 409, beds held; `HARD_BLOCK` never stricter |
| `INV-LOCKOUT-033` | Owner trigger adds no third exception, replacing an outright `HARD_BLOCK` refusal |
| `INV-LOCKOUT-034` | Config transfer maps the legacy bundle key; unmapped drops a decision |
| `INV-LOCKOUT-035` | That hook derives only into an absent mode, before field validation |
| `INV-LOCKOUT-036` | Reversal is a mode change: no migration, no code, nothing repriced |
| `INV-LOCKOUT-037` | The admin-only date override: date-only, explicit `pricingMode`; `shift` freezes every cent |
| `INV-LOCKOUT-073` | Emailing a member about an admin edit is a per-action choice |
| `INV-LOCKOUT-044` | #1780 sweep extends the per-action notify choice to remaining admin emails |
| `INV-LOCKOUT-045` | An account-deletion approval with bookings to cancel claims `APPROVAL_IN_PROGRESS` before cancelling |
| `INV-LOCKOUT-046` | That claim is taken only when there is something irreversible to protect |
| `INV-LOCKOUT-047` | `APPROVAL_IN_PROGRESS` is an OPEN state every outstanding-request reader must count |
| `INV-LOCKOUT-048` | A Full Admin may release a started approval back to `PENDING`, audited |
| `INV-LOCKOUT-049` | Released requests are marked in the row; rejection gated and confirmed |
| `INV-LOCKOUT-050` | The authorised `PENDING` flavour travels into the guarded claim |
| `INV-LOCKOUT-051` | The release and its audit record commit together, under that row's lock |
| `INV-LOCKOUT-052` | Losing a guard to a release is reported as exactly that |
| `INV-LOCKOUT-053` | The override's other `pricingMode` (`INV-LOCKOUT-037`): `recalculate` reprices in full, clamps lifted |
| `INV-LOCKOUT-038` | Under an override an over-capacity target is warn-and-confirm, recorded and audited |
| `INV-LOCKOUT-039` | Per-booking "No emails" withholds everything about that booking, enforced at the mailer |
| `INV-LOCKOUT-054` | Authenticated booking links follow the booking-detail read gate |
| `INV-LOCKOUT-055` | Admin-audience mail is never withheld; the registry's audience is the authority |
| `INV-LOCKOUT-056` | An unreadable switch withholds the send and records the row FAILED |
| `INV-LOCKOUT-057` | Every withhold writes a `SKIPPED_NO_EMAILS` `EmailLog` row with no retained body |
| `INV-LOCKOUT-058` | The retry cron re-reads the switch and booking authority before every replay |
| `INV-LOCKOUT-059` | Waitlist candidacy excludes a silenced booking; two residual cases surfaced, not denied |
| `INV-LOCKOUT-060` | A silenced waitlist entry shows no position and is not counted |
| `INV-LOCKOUT-061` | Xero-sent invoice emails are gated too, superseding the #1705 always-send carve-out |
| `INV-LOCKOUT-062` | Enabling the switch requires an acknowledgement; both set and clear are audited |
| `INV-LOCKOUT-063` | The acknowledgement is a two-button dialog, never a checkbox; `bookings:edit` |
| `INV-LOCKOUT-064` | A persistent banner lists what was withheld, grouped per template with counts |
| `INV-LOCKOUT-065` | Two consequences nothing can record are stated in the acknowledgement dialog |
| `INV-LOCKOUT-066` | A member must never learn the switch exists: render, RSC or reply |
| `INV-LOCKOUT-067` | The per-action notify prompts are not offered while the switch is on |
| `INV-LOCKOUT-068` | The silenced path sends no `notifyMember` flag, never `false` |
| `INV-LOCKOUT-040` | Creation is today-or-future except admin retroactive creates within 365 days |
| `INV-LOCKOUT-071` | Create-time Xero lock-date guard: skipped when disconnected, fails closed, classifies cause |
| `INV-LOCKOUT-072` | Lock-date guard on modify paths: override always, ordinary edits narrowly |
| `INV-LOCKOUT-041` | Shift overrides write no Xero documents; on-behalf over-capacity creates are warn-and-confirm |
| `INV-LOCKOUT-042` | A deliberately over-capacity booking is never destroyed by a later capacity re-check |
| `INV-LOCKOUT-043` | Finished stays' card obligations never linger unseen: disjoint queues, one predicate |

### Booking-policy exceptions

File:
[`invariants/booking-policy-exceptions.md`](invariants/booking-policy-exceptions.md).
Prefix `INV-EXCEPT`.

| ID | Covers |
| --- | --- |
| `INV-EXCEPT-001` | The flow's scope — eligible SOFT failures only — and the immutable, self-proving proposal |
| `INV-EXCEPT-004` | The frozen evidence is authoritative; only reviewed, allowlisted violations can be stored |
| `INV-EXCEPT-005` | A held request's provisional reservation is per-night, directional and durable |
| `INV-EXCEPT-006` | Drift is set algebra over one proposal's frozen and current violations |
| `INV-EXCEPT-007` | `memberMessage` is required, trimmed, at most 1000 characters, normalised once |
| `INV-EXCEPT-008` | Only a `REQUESTED` request may move, once, under a guarded version claim |
| `INV-EXCEPT-009` | Every held bed carries an immutable deadline; only held beds do |
| `INV-EXCEPT-010` | Approval claims, releases and executes in one transaction |
| `INV-EXCEPT-002` | The request-creation half, and the dedicated store a new-booking proposal lives in |
| `INV-EXCEPT-011` | Violations are re-derived server-side; a proposal tripping none is refused |
| `INV-EXCEPT-012` | At most one open request per subject: a NULL-distinct unique index |
| `INV-EXCEPT-013` | Creation never changes a live booking |
| `INV-EXCEPT-014` | Cancel and supersede are guarded; a lost claim runs no side effect |
| `INV-EXCEPT-015` | The officer alert is fire-and-forget after commit, never in-band |
| `INV-EXCEPT-003` | The officer-decision half: approving executes in one transaction, never a status flip |
| `INV-EXCEPT-016` | The capacity recheck covers the full proposed party, excluding the live booking |
| `INV-EXCEPT-017` | The recheck window covers every frozen guest night, not the envelope alone |
| `INV-EXCEPT-018` | Capacity stays a hard refusal; approving officers are not override actors |
| `INV-EXCEPT-019` | Never a false keep-pending, including once the post-commit phase has begun |
| `INV-EXCEPT-020` | A kept-pending capacity conflict is always recorded, on either store |
| `INV-EXCEPT-021` | Live proposals are verified by replaying the frozen delta, never trusted |
| `INV-EXCEPT-035` | A refusal names only what was established, never an unseen cause |
| `INV-EXCEPT-022` | One implementation computes what the delta produces, on every surface |
| `INV-EXCEPT-023` | Only reviewed rules are overridden; ADMIN never borrowed for guest authorisation |
| `INV-EXCEPT-024` | An approved hosting exception is recorded as decided in the same transaction |
| `INV-EXCEPT-025` | Adult-supervision review is never decided by proxy; opens PENDING and BLOCKED |
| `INV-EXCEPT-026` | Reauthorization re-reads the officer's current roles inside the approval transaction |
| `INV-EXCEPT-027` | A decision is explicit, attributable and single-flight against the version shown |
| `INV-EXCEPT-028` | The officer decides a party they were shown, guest by guest |
| `INV-EXCEPT-029` | The settlement-method choice is asked on the decision form, never reported pending |
| `INV-EXCEPT-030` | The member's list returns the officer's note, last conflict and booking |
| `INV-EXCEPT-031` | Approved new bookings get an approval email after commit; modifications do not |
| `INV-EXCEPT-032` | One algorithm decides both request tables, so the flavours cannot drift apart |
| `INV-EXCEPT-033` | A new booking is authorised as the requesting member, not merely created |
| `INV-EXCEPT-034` | A supersede carries the predecessor's attempt count forward |
| `INV-EXCEPT-036` | Stored proposal identities sort by code unit, never by server locale |

### Additional-payment chasing, request holds and refund settlement

File:
[`invariants/additional-payment-chasing.md`](invariants/additional-payment-chasing.md).
Prefix `INV-ADDPAY`.

| ID | Covers |
| --- | --- |
| `INV-ADDPAY-001` | Who is owed an additional payment: booking status and amount together |
| `INV-ADDPAY-023` | A retired obligation is uncollectable; a superseded intent is cancelled at mint |
| `INV-ADDPAY-054` | Cancel-at-mint guarantees are best-effort; retired-intent refunds are announced once |
| `INV-ADDPAY-024` | Two reminders per edit obligation; the chase stops at check-out |
| `INV-ADDPAY-025` | Nothing before the cron cutover is chased; read failures send nothing |
| `INV-ADDPAY-026` | Guarded stamps claim before each send, fenced to the current episode |
| `INV-ADDPAY-027` | One clock: manual and automatic sends share stamps and cooldown |
| `INV-ADDPAY-028` | Only a transmitted message counts as sent; otherwise stamps return |
| `INV-ADDPAY-029` | Silence is refused, not swallowed; unreachability is checked before anything is claimed |
| `INV-ADDPAY-002` | Three side doors into the finished-unpaid state are closed at the door |
| `INV-ADDPAY-003` | A booking left with only non-adults needs admin approval, however caused |
| `INV-ADDPAY-004` | Any pending admin review blocks a paid or completed booking from check-in |
| `INV-ADDPAY-005` | The member edit panel collects that justification proactively; the server stays enforcer |
| `INV-ADDPAY-006` | A quote hold spans the whole quote lifecycle, send through release |
| `INV-ADDPAY-007` | An accepted-but-unpaid quote hold is not protected against a later capacity reduction |
| `INV-ADDPAY-008` | Request approval re-checks each night: held beds stay, extra beds must fit |
| `INV-ADDPAY-009` | A converted booking keeps the held lodge, negotiated price and owning contact |
| `INV-ADDPAY-010` | An admin decline releases the capacity hold from any declinable state |
| `INV-ADDPAY-011` | DECLINED requests are untouchable, quotes retired; standard edits refuse quoted bookings |
| `INV-ADDPAY-012` | The paid-name lock allows only identity-preserving spelling corrections, by four exact tests |
| `INV-ADDPAY-013` | Accepted residual: a one-edit short-name change resembles a typo; audit mitigates |
| `INV-ADDPAY-014` | Reductions against unpaid Xero invoices correct the net delta by credit note |
| `INV-ADDPAY-015` | Refundable base is capped by booking worth, never the payment mirror |
| `INV-ADDPAY-016` | A credit-settled reduction allocates against captured transactions in the same transaction |
| `INV-ADDPAY-017` | Net-positive mixed edits bill one supplementary Xero invoice; repair uses evidence |
| `INV-ADDPAY-055` | Credit-note repair sizes by stored evidence; captured money goes manual |
| `INV-ADDPAY-018` | A cancellation's card-refund debt is durable before any external call |
| `INV-ADDPAY-019` | Xero contact resolution makes every provider call outside any database transaction |
| `INV-ADDPAY-020` | Stepped Stripe refunds settle as per-delta credit notes summing exactly |
| `INV-ADDPAY-021` | Stripe payments: local refund ledger is truth; inbound Xero only raises |
| `INV-ADDPAY-022` | Soft-delete hides a duplicate only when no external money history exists |
| `INV-ADDPAY-030` | Soft-deleted bookings are always CANCELLED and stay so; refusals mostly incidental |
| `INV-ADDPAY-031` | House shape for a deleted-booking guard: 404 for every role, after authorisation |
| `INV-ADDPAY-032` | Superseded by `INV-ADDPAY-035`/`INV-ADDPAY-036`: two writes stay reachable on a soft-deleted booking |
| `INV-ADDPAY-033` | Superseded by `INV-ADDPAY-034`: two unguarded GETs served a deleted booking's data |
| `INV-ADDPAY-034` | One shared "cancelled or removed" sentence for surfaces that explain |
| `INV-ADDPAY-056` | Removed-booking sentence: no names, status 404, refund-request carries both bodies |
| `INV-ADDPAY-035` | Soft-deleted bookings take no member-guest consent answer, from any role |
| `INV-ADDPAY-036` | Modification payments captured on deleted bookings are queued for a human |
| `INV-ADDPAY-057` | Deleted-booking task raise is refund-fenced; deletion cancels in-flight intents |
| `INV-ADDPAY-058` | Webhook auto-refund and confirm-route task never pay the member twice |
| `INV-ADDPAY-037` | Auto-refund leaves DISMISSED task — #2773 orchestrator decision; owner has not ruled; `INV-ADDPAY-039` |
| `INV-ADDPAY-059` | Auto-refund record: four frozen reasons, one DISMISSED row per capture |
| `INV-ADDPAY-060` | Auto-refund record writer takes lock(1) with a 5s/10s budget |
| `INV-ADDPAY-061` | Two record exceptions; hand-resolved one is orchestrator decision; owner has not ruled |
| `INV-ADDPAY-062` | One notification per late-capture event; never build a second |
| `INV-ADDPAY-063` | Payments page shows thirty days of automatic late-capture refunds, read-only |
| `INV-ADDPAY-064` | One shared filter and pinned note prefix define auto-refund rows |
| `INV-ADDPAY-038` | Unmutable alert names population — #2773 orchestrator decision; owner has not ruled; `INV-ADDPAY-039` |
| `INV-ADDPAY-065` | Late-capture alert delivery is locked and never silently unaddressed |
| `INV-ADDPAY-039` | Hand-refunded late capture never refunded again — orchestrator decision; owner has not ruled |
| `INV-ADDPAY-066` | How to reverse the hand-back fence — orchestrator decision; owner has not ruled |
| `INV-ADDPAY-067` | Only COMPLETED blocks the refund — orchestrator decision; owner has not ruled |
| `INV-ADDPAY-068` | Hand-back race is detected and alerted — orchestrator decision; owner has not ruled |
| `INV-ADDPAY-040` | An unpaid review-raised request can be withdrawn; withdrawal retires every instrument, durably |
| `INV-ADDPAY-041` | A voided refund note is never re-adopted or replayed by Xero |
| `INV-ADDPAY-069` | A card refund's voided note waits for an officer, never re-raised |
| `INV-ADDPAY-042` | A voided bank-transfer refund note is undone once, then asked once |
| `INV-ADDPAY-043` | A later bank-transfer hand-back gets its own note, sized on its task |
| `INV-ADDPAY-044` | An edit's after-commit mint leaves no live ask on an ended booking |
| `INV-ADDPAY-045` | Credit released after a Xero offset is asked for once, by card |
| `INV-ADDPAY-046` | A released-credit card payment is recorded on the booking's own invoice |
| `INV-ADDPAY-047` | A bank-transfer card refund gets its own note, keyed on its refund |
| `INV-ADDPAY-048` | Released-credit requests: four weekly reminders, worded by cause |
| `INV-ADDPAY-049` | Released-credit request emails can offer bank transfer payment |
| `INV-ADDPAY-050` | Earlier credit releases are asked for in audited, switchable batches |
| `INV-ADDPAY-051` | An unchaseable released-credit request fails closed to the officers |
| `INV-ADDPAY-052` | A release on an unpaid edit request merges into one request |
| `INV-ADDPAY-053` | A booking settled by a deposit owes one dated balance request |

## Analytics And Privacy

Analytics loading and consent, what this application is allowed to send to
Google, what personal data may appear in a log, and who may read an audit row.
File:
[`invariants/analytics-and-privacy.md`](invariants/analytics-and-privacy.md).
Prefix `INV-PRIV`.

| ID | Covers |
| --- | --- |
| `INV-PRIV-001` | Google Analytics must not load unless all four stated conditions hold |
| `INV-PRIV-002` | Banner enabled with no accepted choice recorded: nothing at all reaches Google |
| `INV-PRIV-003` | Banner disabled: tag loads, banner-era decline invalidated once, preferences opt-out honoured |
| `INV-PRIV-004` | Advertising storage, user data and personalisation are denied in every signal |
| `INV-PRIV-005` | Page views carry origin and pathname only; no query, token, id |
| `INV-PRIV-006` | Exactly one page view per address across client-side navigation, de-duplicated |
| `INV-PRIV-007` | Both hold only if GA history-based enhanced measurement is off |
| `INV-PRIV-008` | Leaving the public site unmounts the runtime, kill-switches, queues a denial |
| `INV-PRIV-009` | Per-browser choice stores consent revision and surface; explicit action bumps it |
| `INV-PRIV-010` | Every one of these fails closed, and the public website still renders |
| `INV-PRIV-011` | Which fields the log/Sentry redactor strips; audit keeps name and address |
| `INV-PRIV-012` | Audit category follows the affected domain; visibility separate; written rows `INV-OPS-012` |
| `INV-PRIV-013` | `admin` writers move only to close a split; fifteen keeps, `lockers` settled |
| `INV-PRIV-014` | Diagnostics filters and typed search reach the provider ungated |
| `INV-PRIV-015` | A hut leader's PIN session: ten minutes' inactivity, twelve-hour ceiling, Lock control |
| `INV-PRIV-016` | Kiosk Group Trip disclosure by tier: linkage ordinal only; never `joinCode` |
| `INV-PRIV-017` | Member lodge roster: off by default, absent keys, no opt-out |
| `INV-PRIV-018` | Member-visible audit text: declared at the write site, denied by default |
| `INV-PRIV-019` | An audit row's subject is a person; an organisation-owned booking records none |
| `INV-PRIV-020` | Credential writes name a person or a named system actor, audited atomically |
| `INV-PRIV-021` | Admin-origin issue-report screenshot pixels are Full-Admin-only; unknown origin fails closed |
| `INV-PRIV-022` | Profile and booking dietary data absent unless one granted module selects it |
| `INV-PRIV-023` | A stay's dietary value is cleared a club-set period after the stay |
| `INV-PRIV-024` | Every outside recipient of personal data is in one census-held register |
| `INV-PRIV-025` | One subject access builder; every personal model placed; own rows only |
| `INV-PRIV-026` | Bulk email declares a category: club notices opt-out, newsletters opt-in |

## Membership Lifecycle

How a membership starts, changes and ends; who may act for whom inside a family;
roles, age tiers, inductions and member merge.
File:
[`invariants/membership-lifecycle.md`](invariants/membership-lifecycle.md).
Prefix `INV-LIFE`, with one exception: `INV-LIFE-062`, the custodian bed hold,
lives in
[`invariants/booking-dates-and-capacity.md`](invariants/booking-dates-and-capacity.md)
beside the `INV-CAP` rules and is listed under Booking Dates And Capacity above.
The `FamilyGroupMember.role` column drop that used to sit inside `INV-LIFE-037`
is now `INV-OPS-005` to `INV-OPS-011` in
[`invariants/operations.md`](invariants/operations.md).

| ID | Covers |
| --- | --- |
| `INV-LIFE-001` | Lifecycle changes must preserve financial, booking, audit, family, privacy and Xero history |
| `INV-LIFE-002` | Cancellation credits a subscription invoice only for its last uncancelled member |
| `INV-LIFE-003` | One cancellation at most credits a subscription invoice: durable first-writer claim |
| `INV-LIFE-004` | Unpaid-invoice approval blocker excuses an invoice only while it awaits crediting |
| `INV-LIFE-005` | Role, membership type, age tier, Xero group, committee: separate axes |
| `INV-LIFE-094` | Subscription category is a fourth billing axis, independent of booking rights |
| `INV-LIFE-089` | Last active Full Admin can never be deactivated, de-logined or archived |
| `INV-LIFE-006` | Cancellation eligibility is an account-holder question, refusing exactly two record classes |
| `INV-LIFE-007` | Member-raised route: active and can-log-in only; family candidates unfiltered by role |
| `INV-LIFE-008` | Member-raised queries must select role columns; otherwise a person reads kiosk |
| `INV-LIFE-009` | Kiosk test is record-class: refused only when `LODGE` is everything |
| `INV-LIFE-010` | The `canLogin` term applies to `SCHOOL` alone; every other class is cancellable |
| `INV-LIFE-011` | Both callers feed the rule one shape; nothing refused is offered |
| `INV-LIFE-012` | Cancellation approval leaves access roles standing, dormant behind `active` and `canLogin` |
| `INV-LIFE-013` | Two paths write `active: true`; each refuses cancelled, archived and deleted members |
| `INV-LIFE-014` | A deleted account yields no session even with `active: true`; providers refuse |
| `INV-LIFE-015` | Structural deletion and adopter-era reserved addresses share one predicate |
| `INV-LIFE-016` | Cancellation clears no roles; admin-access routes re-read `active` and `canLogin` |
| `INV-LIFE-092` | A login-disabled member holds no access and keeps no session |
| `INV-LIFE-017` | Application-approval mapping preserves login uniqueness and auth, and never double-charges coverage |
| `INV-LIFE-066` | The applicant MAP path's #1026 privileged-email gate is Full-Admin-only, fail-closed |
| `INV-LIFE-067` | On-behalf booking pickers are `bookings:edit`-scoped and never require `membership:view` |
| `INV-LIFE-068` | MG4's member-guest picker: email mode `bookings:edit`, name mode also `membership:view` |
| `INV-LIFE-069` | On-behalf creation matches modification, and no on-behalf actor may target themselves |
| `INV-LIFE-070` | A Booking Officer may inline-create a non-login non-member booking owner |
| `INV-LIFE-071` | Legacy `Member.role`, seasonal assignment storage and age tiers stay separate axes |
| `INV-LIFE-072` | Built-in membership types never delete or merge; custom merges have preconditions |
| `INV-LIFE-073` | `NOT_APPLICABLE` is resolved by one shared helper on a four-step precedence ladder |
| `INV-LIFE-018` | Guards for age-exempt types, allowed-tier edits and N/A flips |
| `INV-LIFE-091` | Roll-forward reconciles age tiers in chunks; Xero import only creates assignments |
| `INV-LIFE-019` | `NOT_APPLICABLE` has no `AgeTierSetting` row and sits outside every age-based automation |
| `INV-LIFE-084` | Committee assignment is presentation only; contact routing per assignment via `contactEmailMode` |
| `INV-LIFE-085` | Member photos: scoped endpoint only; public only when rostered and displayed |
| `INV-LIFE-086` | Every stored image has hidden metadata removed; unconfirmed images are refused |
| `INV-LIFE-087` | Seasonal membership type governs pricing and lockout, never access or committee |
| `INV-LIFE-093` | Full and Non-Member stay active with fixed booking rules; drift is repairable |
| `INV-LIFE-020` | 2FA on: the JWT claim flips only via a server-minted challenge |
| `INV-LIFE-021` | A `FamilyGroup` with no `FamilyGroupMember` rows is inert everywhere |
| `INV-LIFE-022` | Family-group facts: the guest-eligibility correction, billing recipients, and memberless groups |
| `INV-LIFE-023` | Unregistered partner invites: single-use hashed token, claimable only by that email |
| `INV-LIFE-024` | Declared partner link: symmetric consented ordered pair; at most one CONFIRMED |
| `INV-LIFE-090` | Partner request API: by-email targets never disclose partner status (D9) |
| `INV-LIFE-025` | Parent/dependant links are limited to four generations and two parents |
| `INV-LIFE-026` | Depth cap checked symmetrically at link time by every parent-link writer |
| `INV-LIFE-027` | Merge is a parent-link writer by consequence; refuses depth and cycles |
| `INV-LIFE-028` | Admin member-create validates on the base client, leaving a millisecond over-deep window |
| `INV-LIFE-029` | Depth walks are level-bounded, report the longest path, refuse incomplete information |
| `INV-LIFE-030` | Parentage is recorded at any age; every real power is gated elsewhere |
| `INV-LIFE-031` | Every row of that table lands on the family-group gate (#2284) |
| `INV-LIFE-032` | Recording a young parent grants only a label and a mail-routing question |
| `INV-LIFE-033` | The parent side still requires active, non-archived, and a person |
| `INV-LIFE-034` | Organisations are excluded by role, never by age tier |
| `INV-LIFE-035` | Family group is the authorisation boundary; every login-holding adult is equal |
| `INV-LIFE-036` | The dividing line is `canLogin`, not age; nothing changes at eighteen |
| `INV-LIFE-037` | The four powers over a non-login member, and the cancellation-request confirmation flag |
| `INV-LIFE-074` | Adding a non-login member notifies them or their family adults |
| `INV-LIFE-075` | A delegated details edit shows read-only provenance on the family cards |
| `INV-LIFE-076` | One-step partner declaration keys on the voucher pointer, not family-group role |
| `INV-LIFE-077` | Family-group membership carries no rank; membership is the only fact recorded |
| `INV-LIFE-038` | What one member may see about another's parent: a deliberate two-layer whitelist |
| `INV-LIFE-039` | That whitelist is enforced server-side field by field; admin surfaces are unchanged |
| `INV-LIFE-040` | Admin link route's other requirements; target never the parent's ancestor |
| `INV-LIFE-041` | Candidate search and write guards: one identity predicate; options validated separately |
| `INV-LIFE-042` | Parent-candidate ranking puts non-minors first: a re-order of eligibles, never a filter |
| `INV-LIFE-043` | Three load-bearing rules: nullable columns, required graph facts, no no-op unsatisfiable clauses |
| `INV-LIFE-044` | Four generations confirmed; transitive email inheritance dropped (owner, 9 Aug 2026) |
| `INV-LIFE-045` | Delete eligibility counts direct dependants only, which stays correct at four generations |
| `INV-LIFE-046` | Family links grant no billing or fee coverage, contract-enforced |
| `INV-LIFE-047` | Email inheritance is DIRECT-PARENT ONLY: inherit from a parent or nobody |
| `INV-LIFE-048` | Accepted gap surfaced: one definition of unreachable, read by both surfaces |
| `INV-LIFE-049` | Two columns: the choice made and the terminal mailbox derived |
| `INV-LIFE-050` | Inherit sources are non-inheriting adults with a real address, or refused |
| `INV-LIFE-051` | Stored pointers are re-read before trust; inheriting members are no mailbox |
| `INV-LIFE-052` | Provenance, not identity, decides what unlinking clears |
| `INV-LIFE-053` | Pointers re-resolve on every address add, change or remove, transactionally |
| `INV-LIFE-054` | Daily convergence sweep backs those calls; safe to re-run |
| `INV-LIFE-055` | All four removal paths detach inbound links, never re-parenting the dependants |
| `INV-LIFE-056` | All four read who they detach before nulling, through one helper |
| `INV-LIFE-057` | The detach notice never claims those members now receive club email |
| `INV-LIFE-058` | Pending nomination states need a documented recovery path; applications never stall |
| `INV-LIFE-059` | Induction sign-off is one overall pass per signer, not an assignment |
| `INV-LIFE-060` | Trusted legacy induction baseline: a one-off exception with a defined population |
| `INV-LIFE-061` | Applying that baseline needs Full Admin and exact confirmations; new rows only |
| `INV-LIFE-063` | Hard delete stays limited to records passing every durable-history eligibility check |
| `INV-LIFE-064` | Family Group screens show a calculated age: one helper, never stored |
| `INV-LIFE-065` | Member profile merge: Full Admin only, additive, master-wins, re-derived field patch |
| `INV-LIFE-088` | Merge protects the four family-link columns three ways; drift refuses (#2437) |
| `INV-LIFE-078` | Every Member-referencing relation is classified move, resolve, cascade or snapshot |
| `INV-LIFE-079` | A meaningful loser subscription colliding with a master-held season blocks merge |
| `INV-LIFE-080` | Xero teardown deactivates the loser's links, re-pointing only the entrance-fee invoice |
| `INV-LIFE-081` | Xero contact writers are lifecycle-fenced under Member row locks |
| `INV-LIFE-082` | Full Admin only, guarded, preview-token-verified, phrase-confirmed and audited |
| `INV-LIFE-083` | Every refusal writes one best-effort, non-PII `MEMBER_MERGE_REFUSED` audit row |

## Integrations

Webhooks, cron idempotency, provider callbacks, and Xero member contact-group
grouping.
File: [`invariants/integrations.md`](invariants/integrations.md). Prefix
`INV-INT`.

| ID | Covers |
| --- | --- |
| `INV-INT-001` | Webhooks and cron jobs must be idempotent |
| `INV-INT-002` | Provider callbacks must verify signature, state or expected origin before local mutation |
| `INV-INT-003` | External provider calls stay outside long database transactions without a documented reason |
| `INV-INT-004` | Email, Xero and payment failures affecting business outcomes are visible and retryable |
| `INV-INT-005` | Logs, webhooks, Sentry, PR comments never expose secrets, tokens, personal data |
| `INV-INT-006` | One club-level mode governs type and age grouping; one rules table |
| `INV-INT-007` | Xero groups are never created or deleted; only managed membership changes |
| `INV-INT-008` | Inactive grouping (`NONE`, no category mapped) is a total no-op |
| `INV-INT-009` | Rules target a canonical age-tier set; empty set is the wildcard |
| `INV-INT-010` | Grouping resolution is pure and mode-driven, most-specific first, with deterministic tie-breaks |
| `INV-INT-011` | Add-suppression: a member already in a matched accepted group is skipped |
| `INV-INT-012` | The cutover migration deactivates every pre-existing rule it did not backfill itself |
| `INV-INT-013` | Mode or rule changes never auto-resync; members re-group on next trigger |
| `INV-INT-014` | Per-member sync: Xero calls outside transactions, ops ledgered, adds before removes |
| `INV-INT-015` | The bulk re-sync is admin-triggered, dry-run-first, chunked, resumable, never moves the watermark |
| `INV-INT-016` | The rooms API keeps its no-`lodgeId` mode for external consumers only |
| `INV-INT-017` | Xero NZBN field carries date of birth via one shared codec |
| `INV-INT-018` | A Xero contact id has at most one local home |
| `INV-INT-019` | A Xero link that cannot be made fails loudly and stays replayable |
| `INV-INT-020` | A school Xero contact transfers once, to its Organisation, on proof |
| `INV-INT-021` | A new Xero account mapping is type-filtered, falls back, and prompts |
| `INV-INT-022` | The missing-contact census: read-only, cache-fresh, ambiguity handed back |
| `INV-INT-023` | The seeding run: funnel-routed, plan-checked, authoritative-or-nothing |
| `INV-INT-024` | Erasure leaves Xero alone; a read-only notice names what it left |
| `INV-INT-025` | Resolved in Xero means done: no automatic retry or re-mint |
| `INV-INT-026` | Outbox workers never read a target from a redacted payload key |
| `INV-INT-027` | Central-server syncing pauses on any API version difference, integer-compared |
| `INV-INT-028` | A refund note resolved by hand records its Xero note, once |
| `INV-INT-029` | Xero outcomes never replace better ones nor land on another claim |
| `INV-INT-030` | Free-beds answer: module and toggle on, signed first, counts only |
| `INV-INT-031` | A Xero payment link retires only on confirmed DELETED, never absence |
| `INV-INT-032` | Stripe payments the app did not create: recorded and alerted once |
| `INV-INT-033` | App booking payments no payment row settles: recorded, alerted once |
| `INV-INT-034` | An organiser note created after a reset: recorded, or alerted once |
| `INV-INT-035` | An unrecorded refund note holds its payment's refund notes until recorded |
| `INV-INT-036` | An account-credit note stamps the one member credit it was raised for |
| `INV-INT-037` | A manual grant queues one Xero note at approval |
| `INV-INT-038` | An abandoned inbound reconcile row is taken over, never shared |
| `INV-INT-039` | A dead webhook attempt is taken over past the lease |
| `INV-INT-040` | Xero off: subscriptions bill in the app only, never invoiced later |
| `INV-INT-041` | A PENDING outbox row always holds a request the outbox can claim |
| `INV-INT-042` | A once-ever alert claim with no email is given back |
| `INV-INT-043` | A stranded QUEUED email is re-sent once or flagged, never twice |
| `INV-INT-044` | A bounce or complaint changes only the email and address named |
| `INV-INT-045` | A deduction of noted credit corrects its Xero note once |
| `INV-INT-046` | An owed alert the database refuses is spooled, then sent once |
| `INV-INT-047` | A relay service report acts only when declared, connected and authenticated |
| `INV-INT-048` | A mailbox bounce acts only for an email sent to that address |
| `INV-INT-049` | Stripe balance evidence is read first, stored once, matched by id |
| `INV-INT-050` | Opt-in category grouping touches only mapped groups, never auto-resyncs |
| `INV-INT-051` | Both axes plan from one read; no mapping changes nothing written |
| `INV-INT-052` | A Google or Microsoft bounce mailbox signs in through the club's app |
| `INV-INT-053` | Stripe fees and payouts post once; locked fees re-date, payouts hold |
| `INV-INT-054` | A reversal resolved by hand says whether its invoice was made |
| `INV-INT-055` | An unrecorded reversal invoice is named on its row, never retried |
| `INV-INT-056` | A dropped Google bounce mailbox grant is revoked, never the same account's |
| `INV-INT-057` | Only the declared live site reads the bounce mailbox |
| `INV-INT-058` | A create Xero never answered is not sent again unseen |

## Operations

Raw SQL, advisory and row locking, production deployment including the worked
windowed column drop, changing what values already stored in a column mean, and
what may be used as test input.
File: [`invariants/operations.md`](invariants/operations.md). Prefixes `INV-OPS`
and `INV-LOCK` — the latter is the two-tier advisory-lock protocol, kept beside
the row-locking rules it is the sibling of.

| ID | Covers |
| --- | --- |
| `INV-OPS-001` | Raw SQL never declares its result shape; lock raw, read typed |
| `INV-LOCK-001` | The scoped tier is the default; the global key is deliberate |
| `INV-LOCK-002` | Global before per-lodge; one helper mints the per-lodge capacity key |
| `INV-LOCK-003` | Every global-lock call site is registered, by site, with its own reason |
| `INV-LOCK-004` | A read taken under a lock uses the caller's transaction client |
| `INV-LOCK-005` | Advisory-lock transactions use fresh READ COMMITTED snapshots |
| `INV-LOCK-006` | A lock(1) waiter states the shared budget; contention is a 503 |
| `INV-OPS-014` | Never interpolate or concatenate into `$queryRawUnsafe` / `$executeRawUnsafe` |
| `INV-OPS-013` | A `"use client"` module never imports server-only code at runtime |
| `INV-OPS-020` | A row-capped admin list shows its total and reaches every row |
| `INV-OPS-002` | Production deployment must respect `docs/BLUE_GREEN_MIGRATION_POLICY.md` |
| `INV-OPS-012` | Audit reclassification ships its backfill or files one; measured audience stated |
| `INV-OPS-005` | Doomed columns need `@ignore`: static defaults and implicit `RETURNING` name them |
| `INV-OPS-006` | Post-drop the compiler catches only `where`; `select` and `create` fail at runtime |
| `INV-OPS-007` | The surviving guard test pins the generated client's shape and raw SQL |
| `INV-OPS-008` | Payload readers must be gone before the drop, not just authorisation readers |
| `INV-OPS-009` | How the role-column drop shipped, and why the two-step plan was superseded |
| `INV-OPS-010` | A windowed drop: the `windowed` ledger row, rollback SQL, operator sequence |
| `INV-OPS-011` | The dropped column's stored values were meaningless rather than frozen |
| `INV-OPS-003` | Public CI and local validation must use test/demo credentials or placeholders |
| `INV-OPS-004` | Production data, backups, live providers and webhooks are not test inputs |
| `INV-OPS-015` | A money seam is never mocked in a test asserting its money |
| `INV-OPS-016` | Member journal grants and database guards forbid mutation |
| `INV-OPS-017` | Third-party deployment and workflow container images require digest pins |
| `INV-OPS-018` | First Bootstrap provisions restricted roles and a separate data key |
| `INV-OPS-019` | Production deploys only a published annotated release tag, or a recorded override |
| `INV-OPS-021` | Newer merges cancel main's runs, bar release merges; releases tag published commits |
| `INV-OPS-022` | The documented Docker first install, seed included, is what CI runs |

## Product Configuration

What varies between clubs gets a configuration surface rather than a constant,
an upgrade that adds one falls back safely, and an unconfigured state is visible
where an operator must act.
File:
[`invariants/product-configuration.md`](invariants/product-configuration.md).
Prefix `INV-CONFIG`. Added by #2720; it is not one of the ten pre-split domain
headings the index keeps verbatim.

| ID | Covers |
| --- | --- |
| `INV-CONFIG-001` | Club-varying values get a configuration surface; upgrades fall back safely and visibly |
| `INV-CONFIG-002` | One persisted IANA club timezone is the sole civil-time authority |
| `INV-CONFIG-003` | One explicit `APP_ENVIRONMENT_ROLE` decides production; nothing inferred, missing is UNKNOWN, deploy blocked |
| `INV-CONFIG-004` | Every application-controlled send passes one environment-aware boundary; four outcomes, all distinguishable |
| `INV-CONFIG-005` | Every application-managed Xero contact write consumes the canonical role; copies contained |
| `INV-CONFIG-006` | One persisted currency and locale; the environment seeds them once |
| `INV-CONFIG-007` | One GST schedule, dated periods; Xero and the journal resolve it |
| `INV-CONFIG-008` | Tax categories map to the club's own Xero rates; none hard-coded |
| `INV-CONFIG-009` | One chosen liability rule for billing and access; NOT_CHOSEN changes nobody |
| `INV-CONFIG-010` | A goodwill line on an expense account carries Sales tax on expenses |

## Single Source Of Truth

A fact is defined once and read from that one place — what this repository
already requires of documentation, required of code. Prefer making the wrong
thing unrepresentable over policing it.
File:
[`invariants/single-source-of-truth.md`](invariants/single-source-of-truth.md).
Prefix `INV-SSOT`. Added by #3126, out of the Club Time epic (#2988) where the
cost of the missing rule was measured rather than argued; it is not one of the
ten pre-split domain headings the index keeps verbatim.

| ID | Covers |
| --- | --- |
| `INV-SSOT-001` | One canonical definition per concept; structural remedy preferred over guard |
| `INV-SSOT-002` | Both sides of a comparison come from one helper; encoding included |
| `INV-SSOT-003` | Authority-bearing parameters carry no default; lint exclusions judged and stated |
| `INV-SSOT-004` | Two instruments claiming independence must measure the same way; `stripComments` lives once |
| `INV-SSOT-005` | Who owns a booking is answered by `bookingOwner()` and nowhere else |
| `INV-SSOT-006` | Id- or input-carrying Prisma `startsWith` prefixes go through `exactPrefix` |
| `INV-SSOT-007` | A failed admin list load shows `AdminLoadError`, never the empty state |
| `INV-SSOT-008` | No static import cycles, Xero facade imports or component-to-route imports |
| `INV-SSOT-009` | A charge's dedup key and display name share one builder only |
| `INV-SSOT-010` | An admin page's heading is its registry label; a census holds it |
| `INV-SSOT-011` | Officer work queues: one registry, one counter, both admin surfaces |
| `INV-SSOT-012` | The site address is read from `NEXTAUTH_URL` in one module |

## Authentication

How the app decides whether a sign-in attempt may proceed, without telling
anyone which accounts exist, which passwords it lets a person choose, how
long a signed-in session lasts, and how recently they proved who they are.
File: [`invariants/authentication.md`](invariants/authentication.md).
Prefix `INV-AUTH`. Added by #4609; it is not one of the ten pre-split domain
headings the index keeps verbatim.

| ID | Covers |
| --- | --- |
| `INV-AUTH-001` | Accounts keyed by an HMAC of the lookup-normalised email, never stored |
| `INV-AUTH-002` | Throttle decides before any Member read; one answer for every account |
| `INV-AUTH-003` | Claimed under row lock before the compare; password or reset clears it |
| `INV-AUTH-004` | Fixed security floor, idle-hour reset, password only, per-process fallback |
| `INV-AUTH-005` | Reset and sign-in-link requests limited per account, answered as accepted |
| `INV-AUTH-006` | Chosen passwords screened by prefix-only breach lookup; fails open |
| `INV-AUTH-007` | Sessions end a fixed time after sign-in; missing stamp is expired |
| `INV-AUTH-008` | Password or authenticator app, five minutes, client cannot stamp |
| `INV-AUTH-009` | A passkey enrols; its challenge lasts two minutes |
| `INV-AUTH-010` | Listed admin routes require a fresh proof first |
| `INV-AUTH-011` | Address sign-in limits exempt signout/session; refusals show a network wait |
| `INV-AUTH-012` | Officers use an app or passkey after grace |
| `INV-AUTH-013` | Password work off the event loop; unusable placeholders; proof-time upgrade; refusal top-up |
| `INV-AUTH-014` | An authenticator code is accepted once, by one guarded claim |
| `INV-AUTH-015` | Email single-use links built on configured origin; templates place them alone |
| `INV-AUTH-016` | Passkey sign-in needs no email and counts as both steps |
| `INV-AUTH-017` | Four emailed links spend their token only on a button press |
| `INV-AUTH-018` | Two-factor tries are counted before the code is checked; five, then locked |

## AI App Connections

How a member connects an AI app to their own account over the Model Context
Protocol: who may hold a connection, how the app obtains and keeps it, how it
ends, and how each action reaches the site as that member.
File: [`invariants/mcp-connections.md`](invariants/mcp-connections.md).
Prefix `INV-MCP`. Added by ALP-653; it is not one of the ten pre-split domain
headings the index keeps verbatim.

| ID | Covers |
| --- | --- |
| `INV-MCP-001` | The `mcpServer` module is the only switch; off answers 404 |
| `INV-MCP-002` | Club policy decides who connects, checked at approval and every use |
| `INV-MCP-003` | PKCE S256, approved redirect hosts, single-use codes, rotating hashed tokens |
| `INV-MCP-004` | ACTIVE ends once as REVOKED or EXPIRED by a guarded claim |
| `INV-MCP-005` | A connection signs in through `auth()` as the member, never freshly |
| `INV-MCP-006` | Every API route method is an action or has a stated exclusion |
| `INV-MCP-007` | Actions reach routes over loopback; scope enforced before dispatch |
| `INV-MCP-008` | Which connection events and action calls write an audit row |
| `INV-MCP-009` | Officer actions need the route's admin area and the officer's own approval |

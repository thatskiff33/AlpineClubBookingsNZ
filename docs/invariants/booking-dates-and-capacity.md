# Booking Dates And Capacity

Audience: Developer, Agent.

Prefixes defined in this file: **`INV-DATE`** — what a lodge night is, when a
stay starts and ends, how dates are stored, compared and rendered — and
**`INV-CAP`** — how many beds exist, who consumes them, and how beds are
allocated.

This file also hosts one rule from another prefix: `INV-LIFE-062`, the custodian
bed hold, re-homed here from `membership-lifecycle.md` by #2706 because it is a
capacity invariant end to end. IDs are location-independent and the index is
authoritative for ID → file, so it keeps its number and its prefix.

Read this file when you are changing anything that decides which NZ calendar day
a booking touches, who is present on a day, how many beds a lodge has, or which
bed a guest is placed in.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines were added, and one relative link path was re-pointed
(`TESTING.md` → `../TESTING.md`).

## The stay boundary: midday NZ to midday NZ (normative)

### INV-DATE-001

This subsection is the normative stay-boundary invariant (epic #2629). It is
stated once, here; write any new stay-boundary sentence elsewhere as a
reference to this subsection rather than a restatement, fold restatements you
find into references as their files are touched, and measure every future
change in this area against it. All
times in this invariant are New Zealand time (Pacific/Auckland). UTC is never
a semantic boundary in this subsection; it appears only as the storage
encoding described at the end (and once as a code-level aside on weekday
derivation).

### INV-DATE-002

- **Lodge night.** Night N is the period from midday NZ on date N to midday NZ
  on date N+1. The boundary is fixed at midday NZ by definition (D-M3): there
  is no configurable boundary, and no time-of-day value participates in the
  stay boundary or in presence. (The kiosk arrive/depart stamps
  `BookingGuest.arrivedAt` / `departedAt` are action audit timestamps, never
  presence inputs. `Booking.expectedArrivalTime` is not one either: since #2621
  it is display-only information for the hut leader — shown on the kiosk and on
  the lobby wall's arrivals board, inside the wall's name-privacy gate — and it
  is read by no boundary, no presence decision and no chore assignment. A member
  who wants to leave before their check-out morning chore talks to the hut
  leader; the system records no departure time and infers none.)

### INV-DATE-003

- **Stay.** A stay is the half-open date range `[checkIn, checkOut)` expanded
  to nights — the motel rule: a guest is in the lodge from midday NZ on their
  check-in date to midday NZ on their check-out date. The check-out date is a
  departure morning, never an occupied night, which is why back-to-back
  handovers and same-day turnover on one bed need no special case. When
  explicit `BookingGuestNight` rows exist they are the authoritative night set
  and the contiguous envelope is ignored.

### INV-DATE-004

- **Presence on an operational day D** — the answer to every human-facing "who
  is here today" question (rosters, kiosk, manifests): morning half
  (midnight to midday NZ) iff D−1 is one of the guest's nights; evening half
  (midday NZ to midnight) iff D is one of their nights; present iff either
  half holds. Derived labels, never independent data: *arriving* =
  evening-half only; *departing* = morning-half only ("leaves today"). Sparse
  multi-segment stays follow the same rule per segment with no exception
  (D-M4): nights {5, 8} give presence on {5, 6, 8, 9} and absence on the gap
  day 7.

### INV-DATE-005

- **Two models, two helper families**, both in
  `src/lib/booking-guest-stay-ranges.ts`. The **night model**
  (`isGuestActiveOnNight` / `getActiveGuestsForNight`) is canonical for
  capacity, availability, pricing, bed allocation, whole-lodge and
  member-night logic — every per-night resource question; under it the
  departure date is never occupied. The **operational-day model** is canonical
  for chore-roster eligibility, the kiosk, print manifests and day statuses —
  every human-facing "who is here today" question. Ownership is strict in both
  directions: an operational-day caller must not reach the night helpers, and a
  capacity caller must not reach the operational-day ones.
  **The operational-day helpers** (#2622) are `getGuestOperationalDayPresence`
  (both halves plus the derived labels), `isGuestOperationallyPresentOnDay`,
  `isGuestArrivingOnDay`, `isGuestDepartingOnDay` and
  `getOperationallyPresentGuestsForDay`. They implement the pure rule above,
  sparse segments included, and take a private key-based copy of the night
  predicate rather than refactoring the frozen night helpers. There is one
  chore-eligibility query, `getOperationalRosterGuestsForDate`
  (`src/lib/roster-eligibility.ts`), read by the admin roster service and the
  kiosk generate route; roster-confirm validation and both chore-cleanup paths
  read the same helpers (D-M6). **Every read surface is converted.**
  `getLodgeVisibleGuestsForDate` survives as a deprecated wrapper that DEFINES
  NOTHING: since #2735 both branches are a straight delegation
  (`includeDepartureDate: false` → the night model, `true` →
  `isGuestOperationallyPresentOnDay`). It exists only so the lobby wall keeps a
  single named entry point a source contract can fence; `lodge-display-state` is
  its **only** caller and no surface may grow a second call. [INV-DATE-023] is
  the standing rule that let its predicate widen safely.

### INV-DATE-020

- **One place turns a stay into nights, and its envelope branch is half-open**
  (#2628). `BookingGuestNight` is the canonical night set;
  `BookingGuest.stayStart`/`stayEnd` is a DERIVED envelope whose `stayEnd` is the
  morning after the last night [INV-DATE-012], and for a sparse stay it silently
  fills the internal gaps. The named helpers in
  `src/lib/booking-guest-stay-ranges.ts` are the one definition and every read
  surface routes at them: `expandStayEnvelopeToNightKeys` (raw half-open
  expansion), `getGuestBedNightKeys` (night set when the guest has one, else the
  envelope — the set form of `isGuestActiveOnNight`),
  `getExplicitGuestBedNightKeys` (explicit rows only, `null` when none, for the
  bed-allocation surfaces), `getGuestDepartureMorningKeys` /
  `isGuestDepartureMorning` (one departure per SEGMENT),
  `getNextGuestBedNightAfter` / `isGuestReturningOnDay` (single-segment bounds),
  and `getEarliestCurrentBedNightDate`. Do not write another
  `eachDateOnlyInRange(guest.stayStart, guest.stayEnd)`;
  `guest-stay-expansion-census.test.ts` counts them per site, so a second copy
  in a declared file fails too.
  **`expandStayEnvelopeToNightKeys` must stay half-open.** Both bed-allocation
  planners are fed ONE PSEUDO-GUEST PER NIGHT (`stayStart = night`,
  `stayEnd = night + 1`); an inclusive expansion gives each a phantom second
  night and the planner claims the morning-after bed while its occupant is still
  in it. `bed-allocation.test.ts` → "pseudo-guest envelope (#2628)" is the
  mutation probe. Two deliberate non-callers: the lifecycle's
  `getGuestNightDatesInRange` reads the explicit rows with NO envelope fallback
  (it feeds both placement and the prune diff), and the planner's
  `guestStayNights` treats an explicitly EMPTY night list as "no demand". A
  guard on whether a bed is still spoken for starts at LAST NIGHT, not today:
  night N runs to midday NZ on date N+1 [INV-DATE-002], so `stayDate >= today`
  forgets this morning's occupant. That widening is for REFUSALS only — the
  partner-share sweeps DELETE rows and stay at `stayDate >= today`, because past
  lodge nights are history [INV-CAP-010]. A refusal built on this rule names the
  first few dates and occupants and says "and more", never the whole history.

### INV-DATE-021

- **A guest's kiosk attendance is one CURRENT state per stay, and every rule
  keyed on "the end of the stay" has to be re-read per segment** (#2628).
  `BookingGuest.arrivedAt` / `departedAt` is a single pair of timestamps meaning
  "where is this person now", not a log of check-ins. A stay with a gap in it
  arrives and leaves once per SEGMENT, so three consequences are load-bearing and
  none of them may be dropped:
  - The kiosk's check-in and check-out buttons BOTH ride on server-derived flags
    (`canMarkArrived`, `canMarkDeparted`) computed where the guest's night rows
    are loaded, never on a rule re-derived in the page from `isArriving` and
    `departedAt`. Those two fields cannot see the night set, and the combination
    they produce on a return night — check-in hidden because a departure is
    recorded, check-out hidden because the night is not a departure morning —
    leaves a hut leader with no control at all on a night the guest is in the
    building.
  - Marking a RETURN arrival (`isGuestReturningOnDay`, which is false for every
    day of every contiguous stay) always marks arrived and CLEARS the superseded
    departure, rather than toggling. That is what keeps the next check-out
    recordable instead of un-recording the previous one, and it is why "Arrived"
    and the faded row read `arrivedAt && !departedAt` rather than `arrivedAt`.
  - The departure chore sweep is bounded by `getNextGuestBedNightAfter`, not by
    "every date after today". Unbounded was correct only while the endpoint
    accepted a single, final departure; on a sparse stay it silently deletes the
    suggested roster generated for a segment the guest is still booked for, and
    toggling the departure back off restores nothing.

### INV-DATE-022

- **A SQL stay filter is a COARSE FILTER, never the answer: every kiosk write
  lookup loads the envelope and then decides over the night rows** (#2737). A
  `where` on `stayStart`/`stayEnd` describes only the envelope, a strict
  SUPERSET of the night set for a sparse stay [INV-DATE-020], so a lookup whose
  authority stops at the `where` accepts a write for a night the guest is at
  home. Both kiosk write lookups in `src/lib/lodge-date-scoping.ts` load coarse
  and decide in code: `findLodgeGuestForDate` (arrive) with
  `isGuestActiveOnNight`, `findLodgeGuestDepartingOnDate` (depart) with
  `isGuestDepartureMorning`. Three things are load-bearing:
  - **The night rule is NOT folded into the `where`.** The fragments there are
    the enforcement gates — member consent, pending admin review,
    lodge scope and booking status — and they collapse to one
    uninformative "nothing matched" so a refused caller learns nothing. "You are
    not booked in tonight" is a fact about the booking, not the caller's rights,
    so arrive answers `409 GUEST_NOT_BOOKED_THIS_NIGHT` while `403` stays
    authorisation and `404` stays uniform. **Depart deliberately keeps the
    uniform `404` for "not a departure morning"**; anyone who adds a specific
    answer must not fold the rule into the `where`.
  - **The coarse filters stay as narrow as each rule allows and are not
    unified.** Arrive's is half-open (`stayEnd: { gt: date }`) because a
    departure morning is never an occupied night [INV-DATE-003]; depart's is
    checkout-inclusive because a departure morning is what it looks for.
  - **A guest carrying no `BookingGuestNight` rows still falls back to the
    envelope**, so every pre-#713 row behaves as it always has; a fixture that
    omits `nights` exercises the fallback, not the rule.
  A server guard is required even where no screen sends the request: the kiosk's
  `canMarkArrived`/`canMarkDeparted` flags [INV-DATE-021] make offer and
  acceptance agree by construction, but a stale page or a direct call bypasses
  the offer.

### INV-DATE-031

**A hut-leader night is covered only when its leader is assigned to it AND in
the lodge that night** (#3818). One night is one duty shift, midday to midday
(`INV-DATE-002`). An assignment's dates alone never answer "is night D
covered?": many rows were stamped through the leader's check-out day.

- **One definition.** `src/lib/hut-leader-night-cover.ts` is the only home.
  The dashboard card, the sidebar badge, the stuck-state tile, the hut-leaders
  calendar, the eligible-members suggestions, the auto-assign cron and the
  overlap guard's custodian exemption read it;
  `hut-leader-night-cover-census.test.ts` fails a reader that reads assignment
  dates as coverage itself.
- **Which nights need one.** Nights with guests on a booking in the hut-leader
  stay set (`INV-DATE-030`), which includes an accepted school booking that
  is CONFIRMED while it awaits its invoice (owner decision on #3820, 13 Oct
  2026). An unaccepted quote's hold makes a school night but needs no leader.
- **Presence, per row.** An ordinary member is present on a night they are a
  guest on that set at the same lodge, consent operationally present, judged
  by `isGuestActiveOnNight` (`INV-DATE-005`). A custodian — holding a bed or
  ticked, `isCustodianOccupancy` — is present on every night the assignment
  covers (`INV-LIFE-062`). A school teacher row is present only while a school
  booking holds capacity at its lodge (#3819).
- **School nights obey the lodge (#3819).** On a school night a present leader
  covers only as a kind the lodge ticks: teacher, custodian, member on that
  booking, or member staying separately.
- **Readers heal rows; nothing is backfilled.** A row ending on its leader's
  check-out day stops covering that night by being read correctly.
- **Changeover labels are derived, never stored.** Day D's morning belongs to
  night D − 1's leader and its afternoon to night D's (`INV-DATE-004`,
  `src/lib/hut-leader-handover.ts`).

### INV-DATE-006

- **The lobby wall is deliberately mixed and stays fenced** (issue hoppers99/AlpineClubBookingsNZ#58): it asks
  BOTH models, each for its own job, and keeps its own code path
  (`src/lib/lodge-display-state.ts`). Its guest-name privacy gate
  (sole-occupancy detection) is a NIGHT count. Everything a viewer reads — who
  is listed, the arriving/departing/staying counters, the bars — is the
  OPERATIONAL DAY, so a guest is shown on every morning they leave, including a
  mid-stay one, and their bar is drawn from their night set with the gap in it
  (#2735). Being mixed is the point: the two answers are different on a
  changeover day and each is right for its own question. The fence is that the
  wall may not be unified onto one family, and that the night count is derived
  independently of the visible list [INV-DATE-023] — widening its night counts
  would put guest names on an unauthenticated public screen during back-to-back
  handovers.

### INV-DATE-023

- **The lobby wall's night count is derived independently of what the wall
  shows** (#2735). `nightTotals` in `src/lib/lodge-display-state.ts` — the input
  to sole-occupancy / whole-lodge detection, which decides whether an
  unauthenticated public screen prints guests' names and phone numbers — is
  taken from the booking's whole guest set through the night model
  (`getActiveGuestsForNight`), never by reading the visible list. It shares no
  term with the visibility rule in either direction, so no change to who is
  DISPLAYED can add or remove a night. This ordering is the standing safety rule:
  the wall's visibility predicate could only be widened to per-segment presence
  because the count had already been decoupled, and anything that couples them
  again must narrow the predicate back first. A departure morning is never a
  night (INV-DATE-003), and `lodge-display-state.test.ts` fails on a sparse-stay
  fixture if one is ever counted as one.
- **Withholding names and drawing a blockout are separate decisions on that
  wall** (#2735). The serialiser keeps two sets: `wholeLodgeBookingIds` (the
  group holds a night INSIDE the window → `DisplayStateBooking.wholeLodge`, the
  blockout panel, the week strip, the rotating `occupancy:whole-lodge-*`
  conditions) and `soleOccupancyBookingIds`, a SUPERSET that also covers a group
  whose only presence in the window is its departure morning. The privacy gate
  (`namesAllowedForBooking`, and the chore-assignee labels that reuse it) asks
  the superset; the blockout view asks the narrow set — a widening here can only
  withhold more names. A row that reaches the wall on a departure morning alone
  must NOT be flagged `wholeLodge`. A `wholeLodge` row is not guaranteed
  contiguous, so any DAY span painted from it is derived from the row's
  `nights`, never from its envelope.

### INV-DATE-007

- **A member departing lodge A and arriving at lodge B on the same date is
  legal**: the two presence windows abut at midday, so the member-night
  conflict rule (below) is satisfied by construction.

### INV-DATE-008

- **Zero-night bookings** (`checkIn == checkOut`) expand to zero nights and
  are present on no day. The shape is deliberately unrepresentable — every
  booking-creating route refuses it — and must stay that way rather than
  becoming an accidental day-visit feature.

### INV-DATE-009

- **Deliberately outside this invariant:**
  - `daysUntilDate` (`src/lib/policies/cancellation.ts:140-158`) and the
    refund tiers it feeds (`getRefundTier` and the refund calculators,
    `src/lib/policies/cancellation.ts:13-90`) measure time *until* a stay
    against an NZ-local-midnight countdown boundary, not nights within it.
    They are not governed by the midday rule; any change there is a money
    change requiring its own issue, its own owner decision, and per-tier
    evidence — never a side effect of work in this area. A twelve-hour shift in
    that boundary moves real bookings across a refund-tier threshold: the same
    cancellation refunds a different amount.
  - The completion cron / unpaid-finished-stays pair keeps its dual check-out
    boundary (#2029, below). Both operate on NZ date-only lodge nights and
    neither is a presence definition; their `<` / `<=` split brackets the
    check-out day deliberately and must not be "aligned" onto one boundary.
  - The custodian bed hold uses deliberate inclusive day semantics (its own
    section below [INV-LIFE-062]): an assignment's `endDate` is a covered day, not a
    departure morning.
  - The kiosk depart lookup matches only the exact departure date — a status
    action window, not a presence rule.
  - The group-join window closes once the stay's check-out date is reached
    (`hasGroupStayFullyEnded`, `src/lib/group-booking.ts:469-476`) — an
    action window on dates, settled by its own owner decision, not a presence
    rule.
  - Minimum-stay derives its weekday as the NZ weekday: `night.getUTCDay()`
    (`src/lib/policies/minimum-stay.ts:56`) is correct precisely because
    nights encode NZ calendar dates (see the storage note). Any future true
    time-of-day instant in this area would silently shift that weekday for
    hosts behind UTC.

### INV-DATE-030

A hut-leader assignment's `startDate`..`endDate` are lodge nights, inclusive
(`INV-DATE-002`), and every writer stores only nights its member stays (#3817,
owner decisions on #3820):

- The auto-assign cron writes the run of consecutive stayed nights containing
  the night it is deciding, cut to the nights around it the member may lead
  (`leadableNightRun`, #3821): never the check-out day, one row per run.
- The manual create and edit refuse a role-only assignment that claims a night
  the member does not stay at that lodge, with no override. Staying means a
  consented guest row on a non-deleted PAID or COMPLETED booking, or a
  CONFIRMED, accepted school booking (owner decision, 13 Oct 2026); owning a
  booking one is not on does not count (3 Oct 2026). Every writer reads it
  (`hutLeaderStayBookingWhere`).
- Exempt: a custodian occupancy (`isCustodianOccupancy`: a held bed,
  `INV-LIFE-062`, or the "Custodian (lives on site)" tick) and a school
  teacher's row. An edit removing the exemption (unticking, Release bed) is
  checked like a date move.
- A ticked custodian takes one space off the lodge's capacity on each covered
  night, as a held bed does, counted once if it also holds a bed. One person is
  one space (owner decision, 3 Oct 2026): on a night a custodian is a counted
  guest there, or in the party being admitted, only the guest counts
  (`custodianOccupancyTakesSpace`), unless they hold a bed while bed allocation
  is on, which allocators keep the guest off.
- Sign-in, kiosk access and the dietary grant run from the day before the first
  night to the day after the last, `[startDate - 1, endDate + 1]`, judged on the
  club's calendar day (`INV-CONFIG-002`); the instructions reader and nav link
  stay open from any time before the stay until that window closes. The one
  definition is `src/lib/hut-leader-access-window.ts`, and every access reader
  routes through it.

### INV-DATE-010

- **Storage encoding, not semantics.** A stored lodge night is a club calendar
  date. The `@db.Date` columns pin that date to UTC midnight internally — an
  instant that renders as club midday in NZST and 1pm during NZ daylight saving,
  which is the same club calendar day either way, so a CI runner in UTC and a
  club in New Zealand agree on the date ([`docs/TESTING.md`](../TESTING.md) pins
  the frozen test clock to an instance of exactly this instant as evidence).
  The UTC-midnight pinning is an internal encoding of the calendar date and
  nothing more: it is NOT the midday boundary instant, and the club's calendar
  day is the semantic truth.
- **That agreement is NOT universal, and an earlier wording of this rule said it
  was.** It held only because every deployment so far sits at or ahead of
  Greenwich. Read one of these values in a zone BEHIND Greenwich and it names the
  PREVIOUS day — measured during epic #2988, which exists to remove exactly that
  assumption. So the encoding is the same everywhere; the day you get back is not,
  unless you decode it correctly.
- **Decode it in UTC, and cite the rules that say so.** `INV-DATE-019` states the
  exact boundaries for truncating a stored `@db.Date` value, and `INV-DATE-026`
  its corollary; those are the authority for a decode, not this rule. What no
  rule may be derived from is one of these values read as a **moment** — an
  instant carrying a time of day — rather than as the calendar date it encodes.
  Do not cite this rule as permission to read one in a zone, and do not cite it
  as a prohibition on decoding one in UTC; several docblocks have paraphrased it
  as its own inverse and propagated that.
- **Show one via `formatStayDate` (#3507, #3511).**

## Date handling rules

### INV-DATE-011

- Lodge bookings use New Zealand date-only nights, not arbitrary timestamps,
  unless a feature explicitly requires time-of-day semantics (the stay-boundary
  invariant above governs what those nights mean).

### INV-DATE-012

- `BookingGuest.stayStart` and `BookingGuest.stayEnd` represent each guest's
  date-only occupancy inside the booking envelope.
  Where a guest has night rows the pair is derived from them, earliest night
  to the morning after the latest, in any order, only through
  `deriveStayEnvelopeFromNights` / `deriveStayEnvelopeFromNightKeys`
  (`src/lib/stay-envelope-from-nights.ts`);
  `stay-envelope-derivation-census.test.ts` fails an inline copy (#5821).
  `pnpm run bookings:audit-stay-range-drift` lists stored pairs that disagree.

### INV-DATE-013

- `@db.Date` columns (e.g. `Booking.checkIn`/`checkOut`,
  `BookingGuest.stayStart`/`stayEnd`, `HutLeaderAssignment.endDate`) store an NZ
  calendar date, encoded internally at UTC midnight (the storage-encoding note
  in the invariant above). Compare them only against date-only values
  (`getTodayDateOnly()` for today; `storedDateOnly()` from
  `src/lib/stored-calendar-day.ts` to normalise one of these columns), never a
  raw `new Date()` or a local-midnight (`setHours(0,0,0,0)`) instant (F8/F32,
  #1888).

  **Not `normalizeDateOnlyForTimeZone()` on one of these columns**, which this
  bullet used to name. It projects the value through the environment zone
  before re-encoding it — the identity for a club at or ahead of Greenwich and
  the PREVIOUS day for one behind it — so it decodes a stored day by asking a
  zone, which is what `INV-DATE-019`'s first exact boundary and `INV-DATE-026`
  settle without one (#3107). It remains correct for a real instant, which is a
  different receiver.

  **The two mistakes fail differently, and the local-midnight one is the worse
  of them (#2838).** A bound value is narrowed to a `DATE` parameter by its UTC
  calendar date, with the time thrown away — `mapArg`'s `case "DATE"` in
  `@prisma/adapter-pg`, which is the adapter `src/lib/prisma.ts` uses. So a raw
  `new Date()` lands on the previous NZ day only for the first ~12-13h of each
  NZ day, whereas `setHours(0,0,0,0)` under the `TZ=Pacific/Auckland` server pin
  is the PREVIOUS UTC day and therefore narrows to `D-1` **all day, every day**.
  There is no window in which it is right, which is why it reads as a stable
  product rule ("access starts on the check-in day") rather than as an
  intermittent bug. Wherever the shorthand `(D-1)T12:00Z` appears unqualified in
  the tree, read it as "the previous UTC day".

  Being one day early on the value means being one day LATE on the window: a
  `checkIn <= tomorrow` / `checkOut >= today` pair evaluated at `D-1` admits
  `[checkIn, checkOut+1]` instead of the intended `[checkIn-1, checkOut]`.

  Lodge access itself is decided by `getKioskAccessTier`
  (`src/lib/kiosk-access.ts`), which derives the day from
  `getTodayDateOnly()` and already implemented `[checkIn-1, checkOut]` for a stay
  and the hut-leader access window (`INV-DATE-030`);
  every `/api/lodge/*` route enforces it, `src/lib/lodge-auth.ts` re-derives the
  same pair, and both dashboard buttons and the nav link point at
  `/lodge/kiosk`. #2838 fixed **three** such constructions feeding **five**
  `@db.Date` reads: the dashboard (`src/app/(authenticated)/dashboard/page.tsx` —
  the staying-guest read, the hut-leader read, and the Upcoming Bookings list),
  the authenticated layout's staying-guest read
  (`src/app/(authenticated)/layout.tsx`), and the age-tier removal guard's
  live-guest count (`src/app/api/admin/age-tier-settings/route.ts`). Their
  boundaries are pinned by
  `src/app/(authenticated)/dashboard/__tests__/dashboard-club-day-boundaries.test.tsx`
  and `src/lib/__tests__/authenticated-layout-club-day-boundaries.test.tsx`.

  **Those three were not the whole class.** `src/lib/xero-booking-repair-utils.ts`
  also exported a bare `setHours` wrapper as `startOfDay`, and
  `xero-booking-repair-load.ts` built the operator repair sweep's `[from, to]`
  window from it. Fixed by **#2868**: that one window fed `Booking.checkIn`
  (`@db.Date`) in the same `OR` as `Booking.createdAt`, `Booking.updatedAt` and
  `BookingModification.createdAt` (bare `DateTime`), so the repair was a SPLIT —
  a date-only bound for the calendar day, a `startOfDateOnlyForTimeZone` bound
  for the three instants — and never a rename. Pinned by
  `src/lib/__tests__/xero-booking-repair-scope-window.test.ts`, which asserts the
  values the adapter hands the driver under three host pins, because each pin can
  only see one half of the defect.

  **A spelling finds candidates; only the CALL GRAPH settles them.** `setHours`
  is not an ISO truncation, so #2684's lint rule cannot see it, and an exported
  wrapper puts it beyond a grep for the pattern — the same way `formatDate` hid
  roughly eighteen Xero document dates from #2682's census. Re-censused on
  #2870's change, the only `setHours` left in non-test application code is
  `guest-chore-token.ts`'s `setHours(getHours() + N)`, which ADDS hours to an
  expiry instant rather than truncating a day — a different operation, and
  outside this class.

  **Read that as "no site is currently known", never as "the class is closed",**
  and note precisely where the residual sits: the trace is sound for everything
  it reached, but the ENUMERATION that fed it is still a spelling, and a wrapper
  named something else is exactly what it would miss. #2684's lint rule is still
  what would close the class.

  A `DateTime` column in the same statement is NOT the same comparison and must
  not be given the date-only value: it holds a real instant, so it takes the
  start-of-club-day instant from `startOfDateOnlyForTimeZone()`. A date-only
  value would push it to club MIDDAY. The dashboard carries both encodings side
  by side (`Booking.draftExpiresAt` and `CalendarEvent.startsAt` against
  `Booking.checkIn`/`checkOut`) and names which is which.

### INV-DATE-025

- **A club-local wall time is not guaranteed to exist, and may exist twice.**
  Deriving an instant from "this date at this clock time in the club's zone" has
  two failure modes that a single offset lookup cannot see, and both are the
  DST transition itself rather than an edge case invented for a test.
- **The kernel resolves it with THREE probes, not two.** Measured across all 418
  zones this runtime knows, on every transition-adjacent day from 2015 to 2036:
  local midnight is **skipped in 19 zones** and **ambiguous in 8**. The
  two-probe correction the legacy helper used names the **wrong calendar day in
  11** of them and differs from the correct answer in 16. It is also blind to an
  ambiguity when both probes land the same side of the transition. Probing a day
  before, at, and a day after — and reading every candidate back — is what closes
  both.
- **The policy is explicit at the call site, on two independent axes.** A
  *skipped* wall time defaults to `reject`, because nothing asks on purpose for a
  moment that never happened; a day-boundary caller opts into
  `nextExistingInstant` so a booking screen can never fail to render. An
  *ambiguous* wall time defaults to `earliest`, because a job scheduled at 01:30
  on a fall-back day should run once, at the first 01:30 — refusing there would
  break a legitimate schedule.
- **Noon is measurably safer than midnight, and that is an argument for the stay
  boundary rather than a happy accident — but it is not a guarantee, and the
  first draft of this bullet over-claimed it.** In the sweep above — 418 zones,
  2015 to 2036 — local noon is **never skipped and never ambiguous**, where
  midnight is skipped in 19 zones and ambiguous in 8. Over a wider 1900–2100
  window noon *is* skipped in 16 zones, and while eleven of those are pre-1968
  local-mean-time one-offs, **five are date-line moves and the most recent was
  2011**: Apia and Fakaofo (2011-12-30), Kiritimati and Enderbury (1994-12-31),
  Kwajalein (1993-08-21). A country moving across the date line skips a whole
  calendar day, noon included.
- So the honest rule is: **the noon-to-noon stay window needs no policy on any
  zone any club runs today, and `noonOfClubDay` still carries one** — because the
  case that would defeat it is a whole-day skip, and a booking screen must render
  rather than throw. Do not read "noon is safe" as "noon cannot be skipped".
- Decided on #2990 (CT-2) under epic #2988; the measurements are that issue's,
  re-runnable from the sweep it records.

### INV-DATE-024

- **`Member.dateOfBirth` is a CALENDAR DAY, stored at UTC midnight.** The column
  is `@db.Date` as of **#2872** (owner decision recorded on #2859). **The writer
  rule did not go away with it**: a column type pins what the database stores,
  not the value a writer computes. Build it with
  `parseDateOnly(\`${yyyy}-${mm}-${dd}\`)`, an explicit `T00:00:00.000Z`, or
  `Date.UTC(...)`. **Never** `new Date(\`${yyyy}-${mm}-${dd}T00:00:00\`)`: with
  no `Z` and no offset that is SERVER-LOCAL midnight, a day early every hour of
  every day under the `TZ=Pacific/Auckland` pin — the F8/F32 hazard
  [INV-DATE-013] on a column that is not a lodge date.
  **`new Date("yyyy-MM-dd")` is not on that list, deliberately**: the zone is
  right, but the constructor rolls an impossible one over silently: `new Date("1990-02-31")` is 3 March and `new Date("1990-04-31")` is 1 May. `parseDateOnly` round-trips the day and returns an invalid `Date` instead, so a value nobody can read as a calendar day never becomes a birthday. Prefer it everywhere.
- **Compare a stored date of birth only against another date-only value.** The
  age-up candidate query's bound must cover the whole cutoff calendar day
  (`src/lib/cron-age-up.ts`, #2859); an age tier moves a price and hosting
  eligibility.
- **Both sides of the age comparison are calendar days, and they read one
  frame** (#3082). `computeAge` (`src/lib/policies/age-tier.ts`) decodes its date
  of birth **and** its reference date in UTC through `requireStoredCalendarDay`,
  which refuses a value carrying a UTC time of day; `getSeasonStartDate` is that
  day at UTC midnight and `seasonStartCalendarDateUnder` the same day as text. Do
  not correct one half.

  `member-age.ts` reads `formatDateOnly` now; "today" on the other side of that comparison is still the club's, and correctly so. Its 29
  February convention differs from `computeAge`'s deliberately (clamp to 28
  February for an identity check versus compare the day as written); the two can
  only disagree when the REFERENCE date is 28 February, and `computeAge`'s
  reference is always a season start, day 1 of a month, so on the price path the
  divergence is **structurally unreachable**.

### INV-DATE-026

- **A column holding a calendar day is `@db.Date`.** Not a bare `DateTime` that
  writers agree to keep at UTC midnight — the schema states it, and PostgreSQL
  refuses to keep a time. #2872 narrowed eleven such columns and the reviewed
  exception list `DATE_ONLY_IN_DATETIME_COLUMN` is now **empty**, which is the
  terminal state it was always meant to reach rather than a temporary quiet.
- **A column only qualifies if EVERY writer agrees.** Three were examined and
  deliberately left as `DateTime`, and the reason is the same each time — one
  writer puts a real moment in them. `MemberInduction.inductionDate` is stamped
  with the clock when the last sign-off lands. `MembershipNominationSettings.gateEffectiveFrom`
  is a date the admin types, except on the branch where they leave it blank and
  the panel's own help text promises it "defaults to the date you first enable
  the gate" — which the route implements as `new Date()`. `CalendarEventSeries.until`
  is written at local **noon**, so a UTC-day truncation would move the stored
  day for half the year and not the other half. Narrowing a mixed column does
  not tidy it; it destroys the evidence of which rows were which, and here it
  would also abort the deploy, because the preflight is fail-closed and every
  such row is an offender.
- **A bare `DateTime` may hold a calendar day only through that list**, one entry
  per field, naming the write that proves it. An entry dies when its column is
  narrowed, and `date-only-encoding-guard.test.ts` fails an entry that outlives
  its fix, so the list cannot silently accumulate.
- **The corollary is the part that actually breaks things: a Prisma bound against
  a `@db.Date` column must be a calendar day at UTC midnight.** The adapter
  narrows whatever instant you hand it, so a bound built as midnight in the club
  zone — or, worse, on the host — becomes the **previous day**, and nothing warns
  you. That is not visible in a schema diff, which is why narrowing a column
  without censusing its readers is the dangerous half of the change. #2872 found
  three: an age-up cutoff that dropped the member born exactly on the
  season-start anniversary (an age tier, and therefore a price), a joined-date
  report bound that started a day early, and a date of birth projected through a
  club zone, which agrees in New Zealand and returns the previous day for any
  club behind UTC.
- `src/lib/__tests__/prisma-date-column-binding.test.ts` is the executable form
  of the corollary, and `DATE_ONLY_COLUMN_FIELDS` — parsed from
  `schema.prisma` rather than hand-listed — is what keeps the field set honest.
- Minted on #2872 (CT-3) under epic #2988.

### INV-DATE-019

- **When a server asks for "today", it asks the club's calendar.**
  `todayDateOnlyForTimeZone()` returns it as a `yyyy-MM-dd` string and
  `getTodayDateOnly()` as a date-only `Date`; both live in `src/lib/date-only.ts`,
  both work on the server and in the browser, and since CT-2 (#2990) both are
  adapters over `clubToday()` in `@/lib/club-time`, which is where new code should
  ask. Never `new Date().toISOString().slice(0, 10)` (or `.substring(0, 10)`, or
  `.split("T")[0]`) — that is the **UTC** day, still *yesterday* in New Zealand
  for roughly the first half of every NZ day (#2682);
  `src/lib/__tests__/nz-today-date-only.test.tsx` freezes the clock inside the
  divergence window and fails the build if the pattern comes back.

  Three exact boundaries on that rule: truncating a `DateTime` column is
  `INV-DATE-027`; adding days to a document date is `INV-DATE-028`; and *the
  member booking calendar and the admin kiosk deliberately derive today from the
  BROWSER's calendar day* (`src/components/booking-calendar.tsx`,
  `src/app/(admin)/admin/booking-desk/book/page.tsx`, #2474, `INV-DATE-014`), so "one way to
  ask" holds for server-side and club-facing derivations, not literally
  everywhere. Any comparison the SERVER then makes is still the club day.

  A date-only value compared against the raw clock is the same mistake in
  reverse: `parseDateOnly("<today NZ>")` is UTC midnight of that day, which is
  still in the *future* of `new Date()` until midday NZ, so a guard written
  `dob > new Date()` refuses today's NZ date — the very date its own picker
  offers. Compare date-only against date-only (`> getTodayDateOnly()`), which is
  what the date-of-birth guards do since #2682.

### INV-DATE-027

- **Truncating an existing `@db.Date` value to its UTC day is fine — it already
  encodes a calendar day at UTC midnight. It is not fine for a `DateTime`
  column.** `createdAt`, `updatedAt` and friends are real instants, so
  `booking.createdAt.toISOString().slice(0, 10)` lands on the previous NZ day all
  morning. Every Xero document date derived from the clock or a stored
  `DateTime` is `formatDateOnlyForTimeZone` (#2697, #2834), as is the
  member-facing "Details last confirmed" line (#2839). **Most such sites are
  invisible to a grep** because they reach the pattern through a wrapper —
  `formatDate` in `src/lib/xero-invoice-helpers.ts` (which is `toISOString().split("T")[0]`) or a private clone of it in `membership-cancellation-xero.ts`, and `toDateInputValue` in
  `src/lib/member-family-service.ts` — so census the call graph, not the
  spelling. Both wrappers remain correct for `@db.Date` receivers only.

  **A generic renderer cannot decide this from the runtime type**: an instant
  and a calendar day are the same `Date` and the same ISO string (#2860). Where
  both kinds render side by side — the member-merge comparison screen — the kind
  is DECLARED per field in `src/lib/member-merge-field-kinds.ts`. That adds no
  exception to the rule; it applies it: instants (`photoUpdatedAt`,
  `hutLeaderEligibleAt`) read through `formatDateOnlyForTimeZone`, while
  `dateOfBirth`, `joinedDate` and `lifeMemberDate` (`@db.Date` since #2872) are
  deliberately NOT — a calendar day decodes in UTC, and only a test reading them
  from a club BEHIND UTC can tell the two apart. `DATE_ONLY_IN_DATETIME_COLUMN`
  is now empty (`INV-DATE-026`).

  One writer does not honour the calendar-day intent: `parseXeroCompanyNumberDate`
  (`src/lib/xero-contacts.ts` and its clone in the import-member-contact route)
  stores SERVER-LOCAL midnight, so a Xero-imported date of birth reads a day
  early until #2859 lands — a storage defect fixed at the writer. The
  `setHours(0, 0, 0, 0)` class is `INV-DATE-013`; neither #2684's lint rule nor
  its guard test sees it. Until that rule lands this class is a known trap, not
  a permitted pattern.

### INV-DATE-028

- **A number of days added to a document date is added in CALENDAR days**, with
  `addDaysDateOnly` over the date-only value — never by adding `days x 24h` to an
  instant and then reading the result on the club's calendar. The Xero
  entrance-fee invoice's 30-day due date and the subscription invoice's
  `dueDays` both step date-only values since #2834.

  The hazard belongs to the club-calendar FIX, not to the pre-#2834 UTC code:
  once the issue date is the club's calendar day, deriving the due date as
  `formatDateOnlyForTimeZone(instant + days x 24h)` reads a shifted instant in a
  zone whose offset may have changed in between. New Zealand leaves daylight
  saving at 03:00 on 5 April 2026, so `30 x 24h` from 00:30 on 15 March yields
  the 13th where thirty calendar days is the 14th. On the subscription invoice
  that is worse than a wrong date: `subscriptionInvoiceMatchesSnapshot` adopts a
  pre-existing Xero invoice only when `invoiceDueIntervalDays` equals the
  charge's frozen `dueDays`, so a 29-day interval would stop an immutable charge
  adopting its own invoice.
  `src/lib/__tests__/xero-document-dates-club-calendar.test.ts` pins both ends
  at the 5 April boundary.

### INV-DATE-014

- **Client-side, a selected lodge night is an NZ date-only `yyyy-MM-dd` string
  carried end-to-end.** The booking calendar (`src/components/booking-calendar.tsx`),
  the member booking wizard, and the admin "book on behalf" kiosk
  (`src/app/(admin)/admin/booking-desk/book/page.tsx`) never hold a lodge night as a
  local-midnight `new Date(year, month, day)` (#2474): that is midnight in the
  BROWSER's zone, off by one for a booker far enough from New Zealand the moment
  it reaches an instant-based API. The value submitted, the club-pinned label,
  the night count, and the hold deadline are all derived from the string via
  `parseDateOnly` / `addDaysDateOnly` / `countNightsDateOnly`, which encode the
  club calendar day at UTC midnight — an encoding and not a moment, per
  `INV-DATE-010`, which also holds the qualification about clubs behind
  Greenwich. `formatCalendarDayOnly(year, monthIndex, day)` is the canonical
  encoder; the #2264 `localCalendarDayToDateOnly` bridge is gone.
  `src/lib/__tests__/booking-calendar-timezone.test.tsx` pins the lodge-night
  identity across browsers behind, at, and ahead of NZ, on an NZ DST-transition
  night. (This is the CLIENT representation; server-side capacity date
  arithmetic keeps its own `@db.Date`/date-only helpers, above.)
- **Since CT-6 (#2991) this fails mechanically rather than by review.** Two
  `no-restricted-syntax` arms over `src/**` ban reading or writing a `Date`
  through the host's clock face — `getFullYear`/`getMonth`/`getDate` and their
  `set*` counterparts, plain and computed — and ban importing `date-fns`, which
  performs the identical read inside `node_modules`. The host-clock arm ships
  with NO exemption; `date-fns` keeps a four-file ratchet, each entry naming
  what it uses and what blocks it. `club-time-boundary-guard.test.ts` proves
  both arms twice — that they RESOLVE at every production path, and that they
  REPORT a violation there — with a clean control at each path so the ban is
  about the host's clock rather than about `Date`.

### INV-DATE-015

- **Rendering** a date or a time is a separate invariant from storing or
  comparing one, with its own single seam: `@/lib/club-time`. The six house
  shapes — "16 Apr 2026", "16 Apr 2026, 11:30 am", "16 April 2026", "11:30 am",
  "April 2026" and "Thu, 16 Apr 2026" — each pin `APP_LOCALE`, and each comes in
  a CALENDAR-DAY form that takes no zone (the kernel pins `timeZone: "UTC"` over
  the UTC-midnight encoding, so the projection is provably the identity) and an
  INSTANT form that requires the club zone explicitly. A bare
  `toLocaleDateString()` / `toLocaleTimeString()` / `toLocaleString()` renders in
  the VIEWER's zone and locale (#2256, #2264); an `eslint` `no-restricted-syntax`
  rule over `src/**` blocks all three, with its documented exclusions in
  `eslint.config.mjs`. Three files format NUMBERS with
  `Number.prototype.toLocaleString` and carry a narrowed rule lifting only that
  call. A screen whose format is
  legitimately none of the six declares a module-level
  `new Intl.DateTimeFormat(APP_LOCALE, { timeZone: APP_TIME_ZONE, … })` constant;
  that, not an `eslint-disable`, is the escape hatch, and there are no disables
  in the tree.
- **Since CT-2 (#2990) the seam is `@/lib/club-time`, and since #3123 it is the
  ONLY one.** `src/lib/nzst-date.ts` and its six `formatNZ*` helpers are
  deleted, **not replaced by a shim, a re-export or a test-only stub, and must
  not be**; `club-time-kernel-census.test.ts` asserts the file has not come
  back. The lint arms are unchanged in what they MATCH.
- **Where the zone those formatters pin comes from is a different invariant.**
  Since CT-1 (#2989) it is the persisted `ClubTimeSettings.timeZone`, read
  through `getClubTimeZone()` — `INV-CONFIG-002` in
  [`product-configuration.md`](product-configuration.md). The environment is
  not the club's civil-time authority; #3567 deleted the transitional
  `APP_TIME_ZONE`. Naming the environment's zone is `INV-DATE-029`.

### INV-DATE-029

- **CT-6 (#2991) closed the recurrence path and counted the remainder.** Naming
  the environment's zone — `process.env.TZ`, `NEXT_PUBLIC_TZ`, or an
  `APP_TIME_ZONE` import — is a lint error under `src/**` outside a named
  ratchet that began at nine files and since #3567 holds one, CT-1's seed
  reader. What a selector cannot express is counted instead:
  `club-time-escape-hatch-census.test.ts` counts the call sites that still let a
  zone-defaulting `@/lib/date-only` helper take the environment's answer. Every
  ceiling there is TIGHT — equal to the live count, with no deliberate slack — so
  a measurement below one means the ceiling is stale, not that there is room.
  They may only fall, and they have: #3113/#3118 took `nzst-date` from 25
  importers to 13, #3107/#3121 took the defaulted calls from 123 in 56 files to
  81 in 52, and **#3123 took the `nzst-date` importer count to zero and then
  deleted the module**, so that ceiling is retired along with its subject.

### INV-DATE-016

- The LONG spelled-out date — `formatClubLongDate` for a calendar day,
  `formatClubInstantLongDate` (or a binding's `instantLongDate`) for a moment —
  is reserved for the MEMBER-FACING surfaces the owner asked to keep it on
  (#2264): booking messages and the emails built from them, the lodge and
  hut-leader instruction "last updated" stamps, and the generated report cover
  — plus the induction record's dates, long since #2256 and on the kernel's
  shape since #3566 rather than a local formatter. Admin and internal screens use the medium shape (`formatClubDate` /
  `formatClubInstantDate`). Until #3123 these were `formatNZLongDate` and
  `formatNZDate` on the retired `nzst-date` adapter; the rule is about the SHAPE,
  not the spelling, and the shape is byte-identical.
  `src/lib/__tests__/member-facing-long-dates.test.ts` pins the four call sites
  so a later "tidy every date onto the medium form" pass fails loudly rather than
  silently shortening what a member reads.

### INV-DATE-017

- Two check-out boundaries coexist by design (#2029; named as a deliberate
  non-presence exception by the stay-boundary invariant above). The completion
  cron flips
  PAID → COMPLETED only once `checkOut < todayNZ` — the entire NZ check-out day
  stays PAID and self-editable/extendable — whereas the admin "finished stay"
  attention queues (`unpaid-finished-stays.ts`) intentionally use
  `checkOut <= todayNZ`. The difference is deliberate and the two operate over
  DISJOINT status sets: the queues surface still-unsettled stays
  (`PAYMENT_PENDING`, or a settled status carrying an unpaid additional delta) on
  the check-out day itself for payment chasing, while completion is a next-day
  transition of PAID bookings. A booking is therefore never both counted as a
  finished-stay-needing-payment AND still PAID-completable under the same rule.

### INV-DATE-018

- Base Reports uses lodge nights, never booking creation time (#2368). Its
  selected From/To window is inclusive and overlaps the half-open booking stay
  `[checkIn, checkOut)` (the stay-boundary invariant above). Every
  non-occupancy figure uses one explicit positive
  cohort: `PENDING`, `PAYMENT_PENDING`, `CONFIRMED`, `PAID`,
  `AWAITING_REVIEW`, and `COMPLETED`, with the same lodge/deleted scope. Count
  bookings once per overlapped bucket. Count guest rows once when their own
  half-open `[stayStart, stayEnd)` envelope overlaps the selected range; sparse
  guest-night rows do not override it.
  Allocate all integer cents of `finalPriceCents` across the
  booking's complete stay before slicing the report range (100/3 = 34/33/33).
  This is **Booked revenue**, not cash. Net Collected is money kept: captured
  cash (a captured addition already inside it; #2408) less refunds and money
  still owed back, plus account credit a cancellation kept. Outstanding
  additions remain separate (#2350). The
  #2408 guard is binding here too: a collected-addition claim without captured
  `ADDITIONAL` transaction evidence must not change cash arithmetic or leak
  transaction rows, but must log and expose an aggregate possible-understatement
  warning in the page, CSV, and PDF. Reports money keeps exact integer cents.
  Occupancy is the deliberate exception: PAID/COMPLETED only, custodian
  occupancy excluded (#2286). Net
  Collected is the second: it counts bookings of any status and never a
  deleted one, through `isInNetCollectedBookingScope` (#3372 decision A). Each
  payment adds only money it took and still holds, so a cancelled booking never
  paid adds nil. Any booking loses at once an open hand-back, an unpaid card
  refund and a late charge awaiting the treasurer; a cancelled one loses late
  bank cash credited back and adds credit it kept
  (`getNetCollectedPaymentParts`; owner, #3811 and #3372). "Refunds owed" and
  "Credits owed" beside it are club-wide, as at today. A refunded status is
  money taken only with capture evidence (`paymentShowsCaptureEvidence`),
  never a Xero-folded mirror alone.

## Capacity and allocation

### INV-CAP-001

- Capacity is per lodge. A booking belongs to exactly one lodge
  (`Booking.lodgeId`); capacity is "beds available on date D at lodge L", and
  no code path may sum beds across lodges into a single club-wide number. Two
  bookings at different lodges never contend for the same beds. The one
  deliberate, documented exception is a reporting-layer occupancy denominator
  that intentionally aggregates active lodges; any such aggregate must be
  recorded in `docs/multi-lodge/lodge-scoping-contract.md` and labelled as
  cross-lodge in the surface that shows it. A single-lodge club is simply a
  club whose `Lodge` table has one active row — the same per-lodge rules apply
  with the lodge dimension hidden by the ADR-002 presentation rule.

### INV-CAP-039

- Every member- or guest-facing screen that shows or takes payment for an
  existing booking names that booking's lodge, read from the booking row
  (`booking.lodge.name`, or the payment-link context's `lodgeName`) and never
  the club's default lodge (#2918, #2919). A screen that asks someone to review
  or pay must show every fact that tells one booking from another, and the
  lodge is one of them (#4948).
- The booking page's Stay Details card, the public payment link's payable card
  and the arrival card name the lodge **always**, in a one-lodge club too, as
  the booking wizard's review step does (#2701): a screen that looks the same
  whether or not the lodge is right cannot warn anyone.
- Member booking **lists** (My Bookings and the dashboard's Next Stay, draft
  and Recent Bookings rows) follow the ADR-002 presentation rule through one
  helper, `bookingListLodgeLabel` in `src/lib/lodges.ts`: the name shows unless
  exactly one lodge is active, and always on a row whose lodge is archived. The
  active-lodge count is read on the server, never from a client-side list that
  can fail to load. Admin booking screens and emails are outside this rule.

### INV-CAP-002

- `lodgeId` is **`NOT NULL`** on the six entity tables (`LodgeRoom`, `Locker`,
  `Season`, `Booking`, `ChoreTemplate`, `HutLeaderAssignment`), enforced
  **without an outage** via a `default_lodge_id()` column default: an old
  (pre-lodge) colour's insert omits `lodgeId` and auto-fills the default lodge,
  so no null is written even mid-blue/green-cutover. `lodgeNullTolerantScope`
  is now a strict `{ lodgeId }`. Policy/settings tables keep a **nullable**
  `lodgeId` (null = club-wide default), scoped via `resolvePolicyRowsForLodge`.
  See `docs/multi-lodge/contract-release.md`.

### INV-CAP-003

- Each lodge's capacity resolves through `getLodgeCapacityStatus` (full
  scenario table in `docs/CAPACITY_MODEL.md`). When the Bed Allocation module
  is on with ≥1 active bed, the physical bed inventory is the placement set and
  the per-lodge `LodgeSettings.capacity` acts as a **maximum sleeping capacity
  ceiling**: the effective capacity is the lower of the two, so a lodge may
  have more beds installed than it is allowed to sleep (`capped_beds`). No
  capacity set — or one at/above the bed count — leaves the bed count as the
  figure (`configured_beds`); only an explicit capacity caps it, never an
  unconfigured fallback. When the module is off, or on with no active beds, the
  capacity is the per-lodge `LodgeSettings.capacity`; if that is unset the lodge
  resolves to capacity 0 (`unconfigured_lodge`). Since #1982 the DB is the sole
  runtime source — `club.json` is no longer a runtime capacity fallback; the
  default lodge's `LodgeSettings.capacity` is backfilled from the config bed
  total by the boot-time self-heal, and any lodge (default or additional) with
  neither configured beds nor a capacity is unbookable rather than overbookable
  until it is set up (the setup-readiness Club Config check warns on
  every active lodge left at 0, #3407).
- The arithmetic itself has **one home**, `src/lib/lodge-effective-capacity.ts`
  (`INV-SSOT-001`): the resolver, the partner-headroom formula
  (`INV-CAP-031`) and the save bounds all live there, and the admin lodge
  configuration screen previews them against an unsaved value, so what an
  officer is told cannot drift from what the save does. A configured capacity
  **above** the active bed count is accepted and explained on that screen —
  never refused, never silently rewritten — and the explanation must name the
  partner spots the surplus allows, because the surplus is the gap that
  headroom is measured against and is therefore never inert (#2724).

### INV-CAP-004

- A booking consumes beds when it is capacity-holding. The implementation
  source of truth is `capacityHoldingBookingFilter()` in
  `src/lib/booking-status.ts`, which every occupancy/availability query uses
  (composed under `AND` with the per-lodge scope, since both are `OR`
  fragments). A booking holds capacity when either (a) its status is in
  `CAPACITY_HOLDING_BOOKING_STATUSES` (PAID, COMPLETED, CONFIRMED,
  AWAITING_REVIEW), or (b) it is PENDING **and** is the converted booking of a
  `BookingRequest` — i.e. an accepted-but-unpaid quote or a directly-approved
  request (issue #1254). Rule (b) refines #737: generic PENDING bookings
  (split-booking non-member children #738, member "only-if-my-guests-come"
  holds) have no `originBookingRequest` and stay non-holding and bumpable, but a
  quote-derived accepted booking keeps its beds until it is paid, expires, or is
  cancelled. Because #737's member-priority bumping only ever touched
  non-holding PENDING rows, an accepted-but-unpaid quote can no longer be bumped
  by a later member booking — this is the intended capacity-priority change.

- A SCHOOL quote can hold adults whose names are pending (#3413). Each one
  consumes one bed per NZ date-only lodge night through
  `BookingRequestPendingAdultReservationNight`, in addition to named guest
  nights. Every canonical occupancy and availability read counts both terms.
  The rows exist only with the request's held `AWAITING_REVIEW` booking; cancelling
  that hold removes them in the same locked transaction. Naming a real adult
  under global then lodge locks replaces one count with one named guest-night
  set atomically. Conversion refuses any unresolved count or reservation.

### INV-CAP-005

- Split-booking guest portion always settles or is notified, never silently
  stranded (#1967). A split non-member child (#738) is auto-charged at its hold
  deadline to the member's card inherited from the parent payment. When the
  parent is settled without a saved card (Internet Banking, or already
  CONFIRMED/PAID/COMPLETED), `cron-confirm-pending.ts` instead mints a tokenised
  `/pay/<token>` PaymentLink and emails it to the member — once per mint,
  deduped on the absence of an active PaymentLink for the child
  (`mintSplitGuestPaymentLinkIfAbsent`) — and fires an admin alert on **every**
  hold-extension run until the child settles. If the parent itself is unpaid (abandoned card), no link is minted or emailed (the guest portion never settles ahead of the member's own place) and the alert fires with parent-unpaid wording instead. Only genuine
  split children qualify: a #796 group joiner always has a `GroupBookingJoin`
  row. No beds are held for the child until it is paid. The same machinery
  backs `POST /api/bookings/[id]/send-guest-payment-link`. A child can end PAID
  while its parent is unpaid or later cancelled — the parent-cancel sweep only
  cancels still-PENDING children — and there is deliberately no auto-cancel past
  check-in (owner policy decision).
  The single live token, and why the link and the auto-charge never both
  settle, is `INV-CAP-037`.
  - **"Inherited from the parent payment" means a card the parent SAVED, not
    merely one it paid with** (#3269, `INV-PAY-053`). The fallback reads the
    parent's `Payment` row through `savedPaymentMethodForBooking`, which counts a
    card only when the row also carries the `stripeSetupIntentId` that saved it.
    A parent that paid its own place by one-off card checkout leaves a payment
    method Stripe refuses to charge again, so its child has no card and takes
    this same payment-link path — the parent is `PAID`, which is the settled
    state this rule already accepts.

### INV-CAP-037

- At most one live token exists per booking
  (every mint revokes-then-creates under the per-lodge advisory lock;
  undelivered emails revoke their link), and the link
  and the saved-card auto-charge never both settle durably: the charge claim
  revokes links, the /pay intent path re-reads the link under the same lock; and
  the on-demand path refuses when a saved card exists. The residual in-flight
  window is backstopped (#1992): a link PaymentIntent minted BEFORE the claim (client secret already in the member's browser) is best-effort cancelled on Stripe by the charge claim before it charges the saved card, and if the member's confirm still wins that race,
  `markBookingPaymentSucceeded` auto-refunds every DISTINCT capture that arrives
  after the settlement on the already-PAID booking (a third too, #4211) — durably (enqueue-then-execute, exactly the duplicate's captured amount, pinned to the duplicate's own transaction) with a loud admin alert — while a SAME-intent replay keeps its byte-identical `already_paid` outcome and the recorded settling capture is never refunded (adjudication under `lock(1)`); on a booking with no usable record of its settler nothing is refunded and the admins are asked to check (`INV-PAY-043`). A capture already
  owned by the superseded-intent recovery machinery (`CANCEL_PAYMENT_INTENT` /
  `REFUND_SUPERSEDED_PAYMENT`) is never mistaken for the settlement side of such
  a pair.

### INV-CAP-006

- Bed-allocation eligibility (`BED_ALLOCATABLE_BOOKING_STATUSES`) is a status-
  only superset of capacity-holding; the `capacity-holding ⊆ bed-allocatable`
  invariant still holds because rule (b) only extends holding to PENDING, which
  is already bed-allocatable (locked by
  `booking-status-bed-allocation-ownership.test.ts`, #813).

### INV-CAP-032

- **Every path that creates a booking guest writes their `BookingGuestNight`
  rows (#2739).** `BookingGuestNight` is the canonical night set; the whole
  bed-allocation surface and (since #2628) the officer card read it and only it.
  A guest created with no rows is a guest the system believes is nowhere. **This is a creation-path
  obligation, not a read-path fallback**: the envelope fallback in
  [INV-DATE-003] exists for pre-#713 history only. The five booking-request
  write points — `approveBookingRequest`, `approveSchoolBookingRequest`,
  `approveMemberWholeLodgeRequest`, `reassignHeldBookingGuests` and
  `holdBookingRequestSlots` — all write them. `HeldBookingGuestInput.nights` is
  REQUIRED and `toPipelineGuestCreateData` requires `nights` with no fallback, so
  a sixth pipeline without a night set is a TYPE ERROR, pinned by `booking-request-guest-nights.test.ts`.
- **The rows are half-open and NZ date-only**, built through the pricing
  engine's own night list: nights over `[checkIn, checkOut)` [INV-DATE-003] at
  the storage encoding [INV-DATE-013].
- **Per-night cents are the engine's where the engine priced the guest, and a
  division of the total where an officer set it.** ENGINE-PRICED (school and
  member whole-lodge approval with no flat total) stores
  `PriceBreakdown.guests[i].perNightCents` verbatim, as `buildGuestCreateData`
  does. OFFICER-TOTAL (public approval, quote hold, flat whole-lodge or manual
  override, backfill) divides to the exact cent with the extra cents on the
  EARLIEST nights — the `evenlySplitCents` vector —
  so Xero line items are byte-identical
  whether the rows exist or not. `buildApprovalGuestNights` refuses a vector that
  does not reconcile to the stored `priceCents` and divides instead.
- **The rows are the #1036 locked prices on the one edit path reaching these
  bookings.** Standard edits refuse a booking-request booking
  (`assertBookingNotQuotePriced`, #1032); of the three shapes
  `booking-batch-modification-service.ts` exempts, only the link-only #2337
  placeholder→member path prices, passing `editedGuestPricingLocks`, which
  re-rates the LINKED row at the member rate; every UNLINKED placeholder keeps
  its negotiated price
  (`src/lib/__tests__/school-booking-request.test.ts`). **This is a real change to what that path charges, and it needs the owner's approval before it ships** — it is not an incidental consequence to be waved through as part of a bed-board fix. Backfill and operator facts: `INV-CAP-035`.

### INV-CAP-035

- **The backfill for existing rows is
  `20260810010000_backfill_booking_request_guest_nights`**, the exact complement
  of #1098's `20260704150000_backfill_booking_guest_nights`. It is idempotent
  (per-guest "has no rows at all" guard plus `ON CONFLICT DO NOTHING`), skips
  cancelled, bumped and soft-deleted bookings, and is proven against a real
  PostgreSQL by its #2418 verification fixture. Two consequences are intended:
  booking-request hut fees now reach the finance revenue reconciliation's booking
  side, and a member an officer linked to a converted booking's guest is credited
  with the nights they really stayed by `countMemberStayNights`.
- **It is a DATA write, ledgered `windowed` by #3933** (its own header predates
  that and says otherwise). The previous colour's in-place hold reassignment
  rewrites a guest's `priceCents` without rewriting night rows, so a quote
  accepted while it serves leaves backfilled nights at the hold's per-night
  prices, and invoicing prefers stored rows over the flat `priceCents`; a
  re-run cannot correct that. Under the windowed sequence no old colour serves
  between migrate and cutover, so no post-cutover re-run is needed. Aborting
  un-does the code but NOT the inserted rows. If the old colour ever serves with
  them, repair the nights its `rollback.sql` query lists (#3214) before
  refreshing the invoice.

### INV-CAP-007

- Auto-allocated stays are **room-continuous per booking** (issue #1677): the
  planner (`buildFirstFitBedAllocationPlan`) places a booking's whole party in
  ONE room for the ENTIRE stay — in free space first, and for capacity-holding
  bookings by displacing whole provisional stays (#1387 preserved) — falling
  back to the legacy per-night split only when no single room can host the
  stay; fallback bookings are reported in
  `BedAllocationPlan.roomContinuityFallbackBookingIds`. One exception: free beds
  that place as many guest-nights, even across rooms, come before parting a child
  from their linked half's adult (ALP-1354). Displacement relocates
  or unallocates a provisional booking's ENTIRE visible stay (one destination
  room) and never night-splits it — whole-stay room claims (Phase 2) evict
  newest bookings first, while the per-night fallback (Phase 3) selects
  victims in room/bed sort order; an
  admin-approved allocation (#776 lock) on ANY night pins the whole booking
  against displacement, as does a stay extending beyond the reconcile load
  envelope. Existing allocation rows are never rewritten by planning — only
  provisional displacement moves rows — and re-planning a fully-allocated
  state is a no-op.

### INV-CAP-008

- **Allocation preferences are per lodge and advisory, never safety
  overrides (#2593):** the board and lifecycle resolve the same strict saved
  order for the booking's lodge. The canonical default is booking cohesion →
  stay continuity → requested room → direct-family cohesion; an explicitly
  saved empty list is valid deterministic neutral behavior. Every hard
  invariant (maximum feasible placement count within a candidate, school
  separation, adult coverage, cross-booking age mix, lodge isolation,
  custodian/exclusive holds, approved-row pins, and displacement safety) is
  scored or enforced ahead of those preferences. Preference values then
  compare the bounded feasible candidates lexicographically from top to bottom;
  disabling a value removes only that comparison. Family cohesion means guests
  sharing at least one family-group id **directly**; connected components,
  direct subsets, capacity-aware high-affinity room packing, and
  maximum-cardinality direct-edge pairings provide bounded candidates but do
  not turn transitive acquaintances into a scored family pair. The planner
  executes at most 24 matching-layout candidates per booking, alongside its
  whole-room, legacy, and displacement trials. This is a deterministic bounded
  heuristic, not a claim of global optimality across all bookings. A settings
  save never moves an existing row: it affects later board suggestions and
  later lifecycle reconciliation only. The board's visible suggestions are a
  preview, never a persistence payload: Run Auto Allocation takes global then
  the selected lodge lock, refuses an unknown or inactive selected lodge, and
  rebuilds the complete scoped plan on that transaction client before writing,
  so a bed/room deactivate, retype, lodge
  mismatch, allocation/approval change, or hard-predicate change committed
  after preview cannot receive a stale AUTO row.

### INV-CAP-009

- **Cross-booking age mix (#1768, owner-set):** a room-night containing minors
  from booking X must never also contain an adult from a DIFFERENT booking —
  planner-enforced in both placement directions on every path (whole-stay,
  per-night split, adult spread, displacement eviction/relocation), including
  against pre-existing `occupiedBedNights`, and held again at the write
  (`settlePlannedMoves`): no room cleared, no newcomer in it. An occupant row with no booking
  attribution conservatively blocks minors (counted as an unknown adult) but
  not adults. The two live halves of one owner's split booking (#738) are one
  booking for this whole rule (`splitBookingParties`, ALP-1354); a Group Trip
  joiner is not. Same-booking mixing is unrestricted, and minors-only ROOMS are
  allowed: the booking-level rule stays night-scoped (Phase 0
  `NO_BOOKING_ADULT` — a minor needs a same-booking adult on-site that night,
  not in the same room). SCHOOL-request bookings (`isSchoolGroup`, from the
  origin/held `BookingRequest.type`) prefer adults together and students
  separate. **A shared DOUBLE bed grants no composition exemption (#2656,
  owner-set):** each of its two occupants counts toward the room-night
  composition under that occupant's OWN booking key, so a double holding an
  adult of booking A and an adult of booking B blocks a third booking's minor
  from that room-night exactly as one adult alone would; the index behind the
  guard is maintained per `bookingGuestId:stayDate` and no composition
  predicate reads the occupant view, pinned by paired regression tests including
  the positive control. The planner never rewrites persisted violations
  (manual/legacy rows) — the board surfaces them as `MINOR_ADULT_MIX` warnings;
  the manual board itself is warned, not blocked, **by design** (owner decision,
  2026-07-11): the invariant binds every automated placement path; the manual
  board is an admin-judgment escape hatch with the warning as its guard. The
  reviewed move (#2595) alone refuses it, by this party rule. Do not add a hard
  block without a fresh owner decision.

### INV-CAP-010

- **Double-bed shared occupancy (#1701):** a `DOUBLE` bed may hold two occupants
  on a night — one primary and one second occupant — when they are declared
  partners: two `ADULT` members holding a **CONFIRMED** `MemberPartnerLink`
  (#1742), the single-source `mayShareDoubleBed()` rule in
  `double-bed-sharing.ts`. A PENDING link grants nothing; both members must
  also still be ACTIVE adults at placement time. (#1744 swapped this signal in
  for the interim same-`FamilyGroup` rule, which wrongly permitted e.g. a
  parent and an adult child.) The precondition is enforced at placement time
  AND swept when it later breaks (#1756): **no future `isSecondOccupant`
  allocation may outlive its partner link or the active-adult precondition**.
  Dissolving a CONFIRMED link (`removeOwnPartnerLink` /
  `adminRemovePartnerLink`), deactivating a member (member edit, bulk update,
  or account-deletion anonymisation), or correcting an ADULT to a minor/N-A
  tier acquires `acquireFuturePartnerSharedAllocationLocks` and runs
  `sweepFuturePartnerSharedAllocationsWithLocksHeld`
  (`partner-share-sweep.ts`; the lock prefix is `partner-share-sweep-locks.ts`)
  in the SAME transaction as the breaking
  event: the pair's future (tonight onwards, NZ date-only) second-occupant
  rows are deleted back to the awaiting-allocation queue — never the primary,
  so the sweep cannot orphan anyone and needs no promotion pass — with a
  `BED_ALLOCATION_PARTNER_SHARE_SWEPT` audit row against BOTH bookings and a
  post-commit admin alert (`admin-partner-share-swept`, "Booking review
  required" preference). A dissolve sweeps only bed-nights whose two occupants
  are exactly the dissolved pair; deactivation/tier change sweeps any future
  shared bed-night involving the member on either side. Past lodge nights are
  history and stay untouched, and the sweep is idempotent (a second run finds
  nothing).

### INV-CAP-030

**Member merge is the fifth writer of this invariant, and needs its own,
validity-driven form (#2595).** Merge COLLAPSES two identities:
`planPartnerLinkMerge` keeps at most one CONFIRMED partner for the master, and
`applyMoves` re-points `BookingGuest.memberId` onto the master while leaving
every bed allocation where it was. Neither #1756 scope
fits, so merge runs `sweepUnbackedFutureSharedDoublesWithLocksHeld`
(`partner-share-unbacked-sweep.ts`): for the `[master, loser]` scope it re-derives
each candidate future bed-night's actual two occupants and re-asks
`mayShareDoubleBedWith` whether they may still
share, sweeping ONLY the bed-nights that fail — only the `isSecondOccupant` row,
with the same `BED_ALLOCATION_PARTNER_SHARE_SWEPT` audit against both bookings
(reason `members_merged`, `issue: 2595`) and the same post-commit admin alert. A
guest with no member on either side is swept without an eligibility round-trip;
a bed-night whose primary is missing is left to the #1750 promotion pass. It is
idempotent.

Its lock prefix is DELIBERATELY narrower than its #1756 sibling's:
`acquireMemberMergePartnerSharedLodgeLocks` takes every affected lodge capacity
key in sorted order BEFORE any member-lifecycle key, and NO global cohort
`lock(1)`. Instead: a wider lodge
derivation (the members' future bed allocations UNION the lodges of EVERY
booking they hold a guest row on, no date filter since #2672) plus two run-time
checks — the sweep re-derives the guest-row lodges under merge's `Member … FOR
UPDATE` and refuses the whole merge with a 409 if the prefix no longer covers
them, and refuses rather than judge a bed-night whose room sits outside the set
(docs/CONCURRENCY_AND_LOCKING.md). That
derivation reads `Booking.lodgeId` as **immutable for the row's life**, which the
schema does not enforce, so `bed-allocation-lock-topology-contract.test.ts` fails
the build on any writer of that column: a `Booking` update takes no lock on
`Member`, so a move committed after the re-derivation would leave the sweep
judging an unserialised lodge with no refusal. What this costs when it holds: on a two-lodge club a merge of a long-standing member effectively holds every lodge capacity key for its whole 120s budget, so concurrent capacity writers at those lodges are rejected with `P2028` rather than merely delayed.

### INV-CAP-031

Membership cancellation and archive need no sweep call: approval is blocked while
ANY future booking or member guest appearance exists. Only an admin adds the
second occupant on the board, and only onto a bed whose primary already **holds
capacity** — checked at PLACEMENT time only (`BED_ALLOCATABLE_BOOKING_STATUSES`
is a deliberate superset of the capacity-holding statuses), so a strong default
rather than a guarantee. Since #2656 the planner **represents** a shared double —
occupant identity is keyed `bedId:stayDate:bookingGuestId`, distinct from the
`bedId:stayDate` capacity key — so it never frees a bed-night one of the pair
still occupies, never treats a two-booking bed-night as a SINGLE-BED displacement
target, and counts an emptied double as one freed bed. (The whole-stay room path is deliberately different: it makes every occupant of a bed-night an eviction candidate and gains the bed only once ALL of them are in the eviction set, so both bookings on a shared double are displaced together or the room is not chosen — see docs/CAPACITY_MODEL.md rule 3.) Auto-allocation never creates a second occupant;
every other bed type stays one occupant per night. DB-enforced without CHECK
constraints: `@@unique([bedId, stayDate, isSecondOccupant])` caps a bed-night at
≤2 rows and a raw-SQL partial unique index (`prisma/partial-unique-indexes.tsv`) caps every non-DOUBLE bed at one;
`BedAllocation.bedType` is the denormalized copy that index reads.

The **base** capacity figure is unchanged — a shared double is ONE bed of
`activeBedCount`, each occupant a full person-night — but each active DOUBLE adds
one **partner-shared slot** of admission headroom (#1745): reserved (only
`checkCapacityForPartnerSharedAdmission` on the admin-initiated partner flow may
use it; every other path reads the base `getLodgeCapacity`), bounded (≤ active
DOUBLE count per night, the sharer's partner holding a base-backed place), and capped by an explicit
`LodgeSettings.capacity`, which limits *people*, so a `capped_beds` lodge gets no
headroom (docs/CAPACITY_MODEL.md).
Initiation is admin-only (#1746): `partnerSharedGuests` flags are rejected for
non-admin actors at route and service, quick-add candidates are server-computed
(`listBookingPartnerSharingCandidates`), and the public wizard carries no
shared-slot affordance. A DOUBLE holding a second occupant cannot be retyped to a
non-double until that occupant is removed. Survivor promotion: `INV-CAP-036`.

### INV-CAP-036

Whenever a shared double loses its primary — a reviewed removal (#2594), a board
move of the primary, a cross-booking cancellation / reconcile prune (#1750), or
the lifecycle displacement apply path (#1387/#1677, promoting since #2656) — the
surviving partner is **auto-promoted** to primary on the vacated bed-night
atomically with the removal on transactional paths. The displacement path reads
the rows it is about to move or delete BEFORE the write, promotes the survivor on
every bed-night that lost its primary, and clears `isSecondOccupant` on a MOVE (a
relocated row lands alone on a bed that was free at plan start). Promotion is
gated on `isSecondOccupant` alone, never the denormalized `bedType` of either
row: an AUTO-allocated row on a real DOUBLE carries the SINGLE default. The
bed-night is therefore never dead-ended behind the orphaned-second-occupant guard
in `resolveSecondOccupant`, and re-pairing follows the normal sharing rules (in particular the promoted primary's booking must hold capacity before a new partner may join).

Single-row paths write one `BED_ALLOCATION_PARTNER_PROMOTED` audit per promotion,
because the partner may belong to a different booking. Two bulk paths batch it —
**range assignment** (#2251, up to 366 bed-nights) and **reviewed removal**
(#2594) — each recording **one `BED_ALLOCATION_PARTNERS_PROMOTED`** entry
targeted at the anchoring booking, listing each promotion (`{allocationId,
bookingId, bookingGuestId, bedId, stayDate}`) up to the audit sanitiser's
50-identity bound with the exact `promotedCount` and a `promotionsTruncated`
flag, so audit rows stay bounded independently of the range length.

The reviewed-removal and board-move services self-wrap read + write + promote in
a transaction; the lifecycle prune captures-before / flips-after on the caller's
client. Stated limit: callers that reconcile on the bare `prisma` singleton
(e.g. `cron-complete-bookings`, the confirm-pending-guests route) can, on a crash
between delete and flip, leave a recoverable orphaned second occupant — visible
on the board and cleared by the next reconcile or a manual move, never a
capacity or double-booking violation.

### INV-CAP-011

- Waitlisted and offered bookings do not consume capacity until confirmed.

### INV-CAP-012

- A waitlist offer reprices the booking at current season rates,
  membership-type policy, group discount, and promo validity at the moment the
  offer is issued; the offer email states the price the member will pay on
  confirmation. The creation-time price snapshot is not a price lock — an
  identical booking made directly on the offer day pays the same. If repricing
  fails, the offer proceeds at the stored snapshot rather than being blocked.
- Two exceptions once a night of the stay has passed (`INV-CAP-044`). A
  shortened stay has no stored-price fallback, because that price covers nights
  that have gone: if it cannot be priced it is not offered. And the lodge's
  setting can let it through under a minimum stay that would refuse the same
  nights booked directly.

### INV-CAP-013

- A linked `Member` may be present on only one live booking per lodge night
  (night as defined by the stay-boundary invariant above, which also makes a
  same-date lodge-to-lodge move legal by construction). This person-night
  guard is separate from bed capacity: it checks draft,
  pending, confirmed/paid/completed, waitlist, offered, and admin-review
  bookings, but ignores cancelled, bumped, deleted, and expired draft rows.

### INV-CAP-014

- A member put on somebody ELSE's booking may take their own place off it, and
  only their own place. The rule is one shared server-side predicate
  (`evaluateGuestSelfRemoval`, `booking-guest-self-removal.ts`): not the
  booking's owner, the guest row is their own, the booking's status is one of
  the eight self-removable ones, the stay is still in the future (NZ date-only
  check-in strictly after today), and they are not the last guest. The
  authoritative gate is `removeBookingGuestInTransaction`, which imports the
  same status set and additionally refuses a quote-priced booking and a settled
  booking whose refund/credit election only the owner or an admin may make.
  Every surface that offers the action — the booking wizard's night-conflict
  card and the booking detail page's own card (#2250) — drives its visibility
  from that predicate rather than a client-side copy of it, so a member is never
  shown a control the service would refuse; where it says no, the action is
  hidden and the reason is stated instead. The booking detail page also passes
  `isQuotePriced` (one indexed `isQuotePricedBooking` lookup, run only when the
  action would otherwise be offered), so the quote-priced refusal is predicted
  rather than discovered on submit. The settled-booking refund/credit election
  stays server-only by design: predicting it needs the price delta of the
  removal, which is the full repricing pass inside the removal transaction, and
  a cheaper guess ("has a captured payment") would hide the action from members
  the service would allow. That refusal surfaces as the service's own
  plain-English 400, which the card shows verbatim.

### INV-CAP-015

- The 409 the person-night guard returns is read by whoever made the request,
  which may be a member adding somebody else as a guest. Its human-readable
  message is therefore composed only from what that requester already supplied —
  the member they tried to book and the nights they chose — plus the next step
  their own `canSelfRemove` / `isOwnBooking` / `isSelfGuest` / `canOpenBooking`
  flags allow. **The payload is scoped to match** (#2250): a conflict row carries
  `bookingId`, `bookingStatus`, `bookingOwnerName`, `bookingCheckIn`,
  `bookingCheckOut` and `guestId` only when the server marked this viewer
  `canOpenBooking` — the booking's own owner, an admin, or the conflicting guest
  themselves. An unentitled row carries nothing but the member the requester
  tried to book, that member's name, the intersection with the nights they chose,
  and the four viewer-aware booleans. The gate lives at the single assembly point
  in `findBookingMemberNightConflicts`, because every route that returns this
  body passes the array straight through; the copy layer
  (`describeBookingMemberNightConflictBooking`) gates independently and fails
  closed, so a row missing the detail says nothing rather than rendering
  `undefined`.

### INV-CAP-016

- The same 409 is produced by flows whose reader cannot change the dates (the
  admin booking-request approve / hold / send-quote routes and the booking
  modify routes), so the server-built message is flow-neutral. Only the booking
  wizard — the one surface whose reader is choosing the dates — renders the next
  step with `canChooseDifferentDates`, which is what adds "…or choose different
  dates" (#2250).

### INV-CAP-017

- The person-night guard is app-level enforcement by design (#1039 item 3): a
  database unique index cannot express it because liveness is booking-status
  dependent and spans `BookingGuest` to `Booking`, which a Postgres partial
  unique index cannot reference. It is race-free because every transaction that
  **creates or re-dates** a member-linked `BookingGuest`/`BookingGuestNight`
  footprint takes its per-lodge capacity lock before running
  `assertNoBookingMemberNightConflicts`, whose first authoritative action takes
  sorted per-member-night advisory locks across lodges (#1881). A writer that
  also moves booking status or money takes global `lock(1)` before those locks.
  The lodge-before-member ordering and the guard's self-lock are frozen by
  `review-findings-contracts.test.ts`. (`CONCURRENCY_AND_LOCKING.md` maps these
  locks alongside the per-member credit lock and the ordering discipline each
  follows.) Writes that do not change the member-night
  footprint — re-pricing, name-only guest edits, lodge arrive/depart timestamps,
  and anonymization that clears the member link — legitimately skip the guard, as
  does the non-member group-join path (`verifyAndCreateNonMemberJoin`, which
  writes only `memberId: null` guests and takes the lock but is a guard no-op).
  When an admin links a booking-request guest to a real member — or opens a
  request that already carries persisted linked members — the linking UI runs an
  **advisory-only** overlap pre-check (`findLinkedGuestMemberNightConflicts`,
  #1226) so any conflict surfaces before approve/hold. The panel computes it on
  load for pre-existing links and on every link/unlink, applying only the latest
  response per request so a slower earlier check can't overwrite a newer one
  (#1226 follow-up). It is non-authoritative — it never throws, blocks, or takes
  the advisory lock, and it excludes the request's own held booking — the
  transactional `assertNoBookingMemberNightConflicts` guard at approve/hold time
  remains the sole enforcer.

### INV-CAP-018

- A member holds at most one group-join roster row per group
  (`GroupBookingJoin` unique on groupBookingId + joinerMemberId, #1039
  item 2). The roster row is written inside the child booking's transaction:
  a duplicate live join aborts the whole transaction, and a row left by a
  cancelled or bumped join is reused on re-join. Non-member join requests
  carry a NULL member id and sit outside the constraint.

### INV-CAP-019

- Draft, pending, waitlist, payment-recovery, and review states must have
  expiry, retry, admin visibility, or repair paths.

### INV-CAP-020

- Linked provisional-child cancellation is guarded against the hold-resolution
  cron (#1881 residual): after a parent cancel, each candidate takes global
  `lock(1)` then its immutable lodge's per-lodge lock, is re-read, and is
  conditionally claimed only while still `PENDING`. A child the cron already
  confirmed or charged is never overwritten, and a lost claim runs none of the
  cancellation side effects.

### INV-CAP-021

- **Exclusive whole-lodge hold (ADR-001, #118):** a night overlapped by a
  capacity-holding booking with `Booking.wholeLodgeHold = true` admits no
  further capacity from any admission path — the night's `availableBeds` is
  hard-blocked at 0, never negative, so it cannot be bypassed by the admin
  over-capacity override (#1668). To non-admins the held lodge presents
  exactly as an ordinary full lodge (decision 6) — in the wording, in the
  nights a refusal names, and in the payload shape those reach the member
  through (#2930) — while a member may join the waitlist over held nights and
  is never promoted while the hold applies; only admin surfaces are told a hold
  is in effect — with ONE exception: where the member lodge roster runs, it
  states the held nights without naming or counting the party (`INV-PRIV-017`,
  owner decision 6 Oct 2026, #3474). Full scenario table in
  `docs/CAPACITY_MODEL.md`, "Exclusive whole-lodge hold — a non-bypassable
  block".

### INV-CAP-022

- **A held booking owns no `BedAllocation` rows (ADR-001 §Bed allocation,
  #2285):** the group implicitly occupies every bed, so both **automatic**
  allocation paths skip it — the admin board excludes it from the
  awaiting-allocation set and the planner, and the lifecycle reconcile prunes
  its rows and never auto-places it (keyed on the flag, not status). Every
  planner additionally re-reads the bookings it is about to write rows for
  immediately before the write, so a hold, cancel or soft delete landing
  between planning and writing cannot be undone by a re-insert. The manual
  board path is guarded separately, at the single allocation-write chokepoint
  added by #2251 (stacked on #2285 and landing with it): every manual path —
  single-night board placement, the bulk multi-night drop and range assignment —
  goes through `assertGuestAndBedForAllocation`, which refuses a held booking, so
  a hand-placed row can no longer be created only to be swept by the next
  reconcile. The exclusive-hold toggle reconciles both directions (set prunes, release
  re-plans), and a school approval granting exclusivity prunes after stamping
  the hold; both record the removed rows in their audit entry so a mistaken
  hold can be undone by hand. Divergence guard:
  `src/lib/__tests__/held-booking-allocation-agreement.test.ts`.

### INV-CAP-023

- **A held booking's nights ARE occupied as far as both planners are concerned
  (ADR-001 amendment, #2285, resolved by #2317):** a whole-lodge hold's nights
  are synthesised into both bed-allocation planners as **unattributed,
  non-displaceable** occupancy — every active bed, every held night, less
  custodian-held bed-nights (`INV-CAP-038`, #2698) — while the hold owns no
  `BedAllocation` row. The rows carry a null booking and a null
  guest (#1768 "unknown occupant" shape), so a `MOVE` or `UNALLOCATE` has
  nothing to target. A tierless unknown occupant counts as an adult for the cross-booking
  age-mix guard. An officer-kept overlapping booking is therefore never
  auto-placed onto beds the held group is using; those guest-nights surface as
  `NO_BED_AVAILABLE`. Being unattributed is a property of the
  bed-NIGHT: a real `BedAllocation` row can legitimately share a held bed-night,
  planner occupancy is keyed `bedId:stayDate`, and evicting the co-located booking releases that booking's
  claim and never the hold's. **The blocking predicate is the capacity engine's
  own** — `wholeLodgeHold` AND `bookingHoldsCapacity` /
  `capacityHoldingBookingFilter()` over the same lodge — so a planner can never
  report a night as held that the engine would admit into, and a stale hold flag on a booking that stopped holding capacity blocks nothing in either place. (The one deliberate asymmetry is direction-safe: where the planner cannot resolve a lodge for a hold or a room it treats the night as held, which refuses a bed the engine would have admitted rather than the reverse. Both columns are NOT NULL, so this is a dead branch kept conservative.) Both writers re-read the live holds on the
  client that is about to write; every placement transaction this code **opens
  itself** takes the per-lodge advisory lock first, while a reconcile inside a
  CALLER's transaction inherits that caller's lock discipline and relies on the
  re-read. **Manual placement is deliberately
  untouched:** ADR-001 decision 1 hands an overlap to the booking officer, and a
  write-time refusal would remove that path. The officer sees the board's banner
  plus the **Overlaps exclusive hold** chip on the clashing booking; the bed GRID does not mark held cells, and a hold with no guests entered yet blocks without appearing in the
  banner. Source `exclusive-hold-occupancy.ts`; guards `exclusive-hold-planner-occupancy.test.ts` and `custodian-write-path-contract.test.ts`.

### INV-CAP-024

- **The requested-room lock follows the approved rows, not the hold (#776,
  #2285):** setting an exclusive hold prunes the booking's approved allocations,
  so `isBookingBedAllocationLocked` goes false and the member's requested-room
  editor re-opens; the re-plan after a clear creates unapproved AUTO rows, so it
  stays open until an admin approves again. Intended: with no allocated beds
  there is nothing for the lock to protect.

### INV-CAP-025

- **Approving beds is always scoped, and the booking is a first-class scope
  (#2252):** `approveBedAllocations` stamps `approvedAt`/`approvedByMemberId`
  only where `approvedAt: null`, and refuses outright when NONE of its three
  selectors — `allocationIds`, a date `range`, or a `bookingId` — is given, so
  an unselected approval can never stamp every pending row in the database.
  `bookingId` is sufficient ON ITS OWN and only ever narrows when combined with
  the others; it exists because the in-booking panel has no safe alternative
  (`allocationIds` caps at 250 and a long stay can exceed it, and the `from`/`to`
  form approves every pending allocation of every booking in the window). A
  booking-scoped approval audits `BED_ALLOCATION_APPROVED` with
  `targetId` = the booking id, because the booking page's audit deep link
  searches `targetId` and never metadata. The booking selector honours the same
  ADR-003 lodge scope the range selector does, so the approve can never reach
  wider than the lodge-scoped read the officer was shown — an anomalous row of
  the booking in another lodge's room is neither displayed nor confirmed.

### INV-CAP-026

- **The requested-room lock is two-way, and nothing pretends otherwise
  (#776, #2252, #2594):** no un-approve action exists and none is invented, but
  two ordinary paths can take a booking's last approved row away and re-open the
  member's editor — a board MOVE re-drafts the row it updates (the upsert's
  update branch clears `approvedAt`/`approvedByMemberId`), and reviewed removal
  deletes it. The removal preview computes `reopenedBookings` from every approved
  row on each affected booking, never only the 31-night page on screen, and the
  shared dialog names that consequence before apply. Member requested-room
  writes take global `lock(1)`, lock and re-read the booking row, then use a
  guarded update whose predicate still says no approved allocation exists; an
  approval or removal that wins first therefore changes the authoritative answer
  rather than being crossed by a stale room-request write.
  The same three paths (single-night/drag placements, `source: "AUTO"`
  suggestions, and move re-drafts) are why draft rows persist under #2251's
  auto-approve, and why a confirmation affordance stays meaningful.

### INV-CAP-027

- **Existing allocation moves preserve their lodge nights, require review, and
  commit atomically (#2366, #2595):** an existing-chip drag or **Move to bed**
  menu choice selects a destination bed only; the hovered column is never a
  target date, and both pointer and keyboard paths open the same confirmation
  dialog before any write. The reviewed request is an exclusive typed shape:
  anchor allocation, destination bed, `ALLOCATION_NIGHT` or `BOOKING_GUEST`
  scope, and `v1:<sha256>` preview digest. The legacy `{ allocationIds, bedId }`
  request remains capped at the 31-night board limit for older callers.

  Night scope resolves the anchor only. Person scope resolves every existing
  row for that guest on that booking, including sparse/off-screen nights, up to
  366; it creates no missing guest-night or allocation. Preview needs
  `bookings:view`, writes nothing, and separates changed/noop rows while showing
  approval re-draft, shared-double promotions, and every hard refusal. The
  digest binds the full selected and relevant occupant sets plus booking,
  guest-night, consent, member/age, partner-link, destination, custodian-hold,
  whole-lodge-hold and derived feasibility state. Counterpart identities never
  enter the response.

  Apply needs `bookings:edit` and takes global `lock(1)` -> the complete sorted
  source/destination/booking/occupant lodge union -> sorted member-lifecycle ->
  sorted member-partner-link -> deterministic allocation-row locks. It re-reads
  and re-digests before one guarded `UPDATE ... FROM (VALUES ...)` statement
  (up to 366 rows, explicit 30-second transaction and 10-second acquisition
  budgets). Cancellation uses the same global key, so a move can never resurrect
  a pruned row. Changed rows keep their original NZ dates, become unapproved
  `MANUAL` drafts, and commit with any partner promotions and bounded causal
  audits. Unchanged rows are digest-bound but excluded from feasibility,
  promotion, write, re-draft, and audit. An all-noop confirmation succeeds with
  explicit feedback and no audit. Any stale fact, conflict, or guarded-count
  mismatch refuses atomically; a stale digest carries a refreshed preview and
  requires confirmation again. Bucket-to-board placement keeps its separate
  per-night partial-conflict contract.

### INV-CAP-028

- **Destructive allocation removal is preview-bound and never replans
  (#2594):** every UI entry point uses
  `POST`/`PUT /api/admin/bed-allocation/allocations/removal`; the old direct
  `DELETE /api/admin/bed-allocation/allocations/[id]` route is retired. Preview
  needs `bookings:view`, writes nothing, and accepts exactly one of four scopes:
  one anchored allocation, one guest on one booking, one whole booking, or one
  lodge's half-open visible window of at most 31 nights. Guest and booking scope
  include off-screen rows by design; window scope never crosses its lodge or
  visible dates. Category selection is a non-empty subset of three mutually
  exclusive classifications: unapproved `AUTO`, unapproved `MANUAL`, and any
  approved row regardless of source.

  The `v1:<sha256>` preview digest includes canonical scope, sorted categories,
  every matching row's mutable identity, every approved row on the affected
  bookings, and every causal shared-double sibling. Apply needs `bookings:edit`,
  resolves the immutable booking lodge plus the reviewed anchor lodge, then
  takes global `lock(1)` → sorted lodge locks → sorted allocation-row locks
  before an authoritative re-preview. ID- and bed-night-expanded queries use
  sorted 10,000-value chunks under that same transaction, below PostgreSQL's
  bind-parameter ceiling without weakening all-or-nothing rollback. A matching or causal row in any third
  lodge is refused without mutation. If an aggregate booking/person preview's
  opening row disappeared, the refreshed preview re-anchors to the lowest-id
  matching survivor so a subsequent reviewed apply is reachable.
  A missing/moved anchor, changed category membership, new approval, promotion
  change, or any other digest drift returns 409 with a refreshed preview and
  writes nothing. A matching apply deletes the complete reviewed set, promotes
  any stranded shared-double second occupants, and writes one bounded operation
  audit plus one bounded promotion audit in the same transaction. It never calls
  board or lifecycle auto-allocation: no replacement row appears until an admin
  explicitly places it or runs auto-allocation later.

### INV-CAP-029

- **A range assignment writes all or nothing, and records itself once (#2251):**
  `assignBedRange` scans, writes and audits inside one transaction. If any
  requested night is blocked, NOTHING is written and the caller receives a
  per-night refusal in one of three never-merged categories — `BED_TAKEN` (a
  provisional occupant counts), `GUEST_NOT_BOOKED` (a bad request, never a
  silent skip, including a gap night of a non-contiguous stay, #713), and
  `EXCLUSIVE_HOLD`, meaning **the guest's OWN booking** holds the lodge
  (ADR-001's short-circuit). Another booking's overlapping hold is surfaced on
  the board (`overlapsExclusiveHold`), not refused here. A partial result exists
  only when a human sends the explicit `nights` list they were shown — the
  server writes exactly that set or refuses it with a fresh report. Every
  attempt that COMPLETES — applied or refused — produces exactly ONE
  `BED_ALLOCATION_RANGE_SET` audit entry against the booking id in the same
  transaction; an attempt that THROWS rolls back and records nothing. That entry
  records shape, not people: night counts and runs per category plus booking
  ids, with guests' names only in the API response. The only other row the
  transaction may write is the single batched `BED_ALLOCATION_PARTNERS_PROMOTED`
  entry (`INV-CAP-036`), so **both the statement count and the audit-row count
  are fixed whatever the night count**. Proceeding past `GUEST_NOT_BOOKED`
  nights requires an explicit on-screen confirmation naming how many nights are
  not part of the guest's booking (never "outside the stay") and how many will
  be written. The 31-night `MAX_BED_ALLOCATION_RANGE_NIGHTS` bounds the board's
  READ window, not this write; lodge capacity never reads `BedAllocation` rows.
  Placement paths nevertheless take the destination lodge's capacity lock because
  custodian holds share the bed inventory (#2286). The write bound
  (`MAX_BED_ALLOCATION_ASSIGN_RANGE_NIGHTS`, 366) keeps one transaction finite
  and is **refused at, never silently truncated to** — as is every board window
  the admin types.

### INV-CAP-033

- **The bed-allocation board never offers a bed choice without a concrete lodge,
  and every club-wide board says why it is club-wide (#2701):** the board's
  lodge scope is one of five named states — `lodge`, `all`, `empty`,
  `resolving`, `unavailable` — and **the set is total**: every combination of
  selection, permission, failure, loading and option count lands on exactly one.
  `all` carries the REASON it was reached — `chosen` from the selector (or a
  `?lodgeId=` naming the sentinel), or `no-lodge-permission` for a role that may
  open this board but not read the lodge list (the shipped `ADMIN_MEMBERSHIP`
  and `FINANCE_ADMIN` presets); both are honest, read-only views that say which
  they are. `resolving` fetches no dashboard, so a direct visit cannot render a
  club-wide board on its way to a real lodge; `unavailable` (a
  `/api/admin/lodges` failure that is **not** a 403) is an error with a retry,
  distinguishable from `all` **by construction**. Without a concrete lodge,
  every allocation control that needs one is disabled with its reason on
  screen: Select bed and Allocate, Move to bed, drag-and-drop, Assign range, Run
  Auto Allocation, Approve Visible, Reset allocations, Remove allocation, and the
  per-lodge preferences section. This is a rule about what the operator is
  OFFERED; it layers on top of, never replaces, the writer-side refusals
  (`assertGuestAndBedForAllocation` and `LODGE_MISMATCH` in
  `bed-allocation-move.ts`). A read-side backstop mirrors them:
  `GET /api/admin/bed-allocation` refuses a `lodgeId` contradicting a named
  `bookingId` with a 409 `LODGE_MISMATCH`; an unresolvable `bookingId` never
  triggers it. **While a booking is focused, its lodge is authoritative and the
  selector's ADR-002 default must not write at all** — that default fires
  whenever fewer than two ACTIVE lodges are offered, so left running it
  overwrites the server-derived lodge and re-fires the request in a loop; a
  booking at a DEACTIVATED lodge is the reachable case.

### INV-CAP-034

- **A booking names its lodge, and the server never fills the blank (#2701):**
  `POST /api/bookings` refuses a create carrying no `lodgeId` with a 400 and
  `code: "BOOKING_LODGE_REQUIRED"`, checked BEFORE any lodge resolution so the
  club's default lodge is unreached — one gate instead of one guard per surface.
  Four consequences are load-bearing:
  - **The shared resolver stays permissive.** `resolveOptionalActiveLodgeId`
    still defaults for READS, where an omitted lodge legitimately means the
    whole club — the mode `INV-INT-016` retains for outside consumers. The
    strictness belongs on the write, not in the helper.
  - **A member is always shown the lodge they are booking**, on every booking
    including in a single-lodge club.
  - **A member cannot complete a booking whose lodge is unknown; an admin
    booking on someone's behalf may continue**, with the lodge named on screen
    before anything is written. The member Dates step is the transport boundary
    as well as the visual one: loading, failed, forbidden and successful-empty
    lodge lists mount no availability calendar and issue no lodge-dependent
    room, availability, policy, quote, create, waitlist, draft or
    exception-request call. A retry returns to Dates, reloads the options and
    waits for a selected id validated by that successful response.
  - **Every booking-create service requires the authoritative lodge, including
    callers that bypass the HTTP route.** Copying a booking carries the source
    booking's `lodgeId`; a member joining a group carries the organiser
    booking's resolved lodge. The shared TypeScript input makes `lodgeId`
    required, and every public create service runtime-refuses a missing, blank
    or unchecked value before it can call the permissive read resolver. The
    exact call-site census in `booking-create-requires-lodge.test.ts` fails on
    insertion/deletion drift, indirect argument objects and an explicit
    `undefined`, `null` or `void` value.

### INV-CAP-038

- **A whole-lodge hold excludes custodian-held bed-nights, per overlapping
  night (#2698, owner decision 9 Aug 2026):** the two sets are disjoint and
  together are the lodge's capacity for that night, so a held night is still a
  full lodge (ADR-001 decision 6),
  `occupiedBeds + availableBeds === lodgeCapacity` still holds (#155), and
  admission is untouched (`INV-CAP-021`).
- **NO CAPACITY NUMBER CHANGES, AND THAT IS THE RULE — not a half-built version
  of it** (owner confirmation, 12 Sep 2026): `wholeLodgeHeldNightOccupiedBeds`
  is identically `lodgeCapacity` for every input. **A future change that makes a
  held night's numbers move is a change to this invariant, not an
  implementation of it.**
- **Coverage is DERIVED at read time, never stored, never a second
  inventory.** Per bed-night:
  `isCustodianHeldBedNight`, read by the planner and
  `findWholeLodgeHoldAmendments`. Per night: `wholeLodgeHoldRepresentedBeds`
  subtracts `findCustodianOccupancies`, which also counts a bedless ticked
  custodian (#3817), so a held night's planner gives the hold one bed more
  (stated limit; admission unchanged).
- **Whole-lodge flat pricing does not change because a represented bed set
  narrows**: `priceWholeLodgeFlat` never reads a bed count.
- **Only one direction asks.** Setting a hold over a custodian's nights is
  correct by construction. A custodian landing on an existing hold's nights
  narrows that booking's sole occupancy, so the hut-leaders `POST` and `PUT`
  refuse it — `409 CUSTODIAN_OVERLAPS_WHOLE_LODGE_HOLD`, naming the affected
  nights and holding bookings and nothing more (`INV-PRIV`) — until the officer
  re-sends `amendOverlappingHolds: true`. Acceptance and assignment commit in
  ONE transaction, both or neither; the audited acceptance
  (`booking.wholeLodgeHold.custodianAmended`, category `booking`) IS the
  amendment.
- **Lock order (`INV-LOCK-002`):** the accept path takes global
  `pg_advisory_xact_lock(1)` and THEN `acquireLodgeCapacityLock`, decided from
  the request before any lock is taken; the hut-leader `DELETE` takes the lodge
  key too.
- Guards: `exclusive-hold-planner-occupancy.test.ts`,
  `custodian-assignment-validation.test.ts`,
  `custodian-hut-leaders-route.test.ts`,
  `lodge-admission-lock-contract.test.ts`. Narrative:
  `docs/CAPACITY_MODEL.md` "The custodian's bed sits outside the held pool".

### INV-CAP-040

- **An import claims beds like any other writer, with no overbook option**
  (#5005). Each imported booking is written in its own transaction under global
  `pg_advisory_xact_lock(1)`, then `acquireLodgeCapacityLock`, then the
  person-night and member-credit keys (`INV-LOCK-002`). Under them it re-runs
  every check the preview ran: the Booking Ref, the members, the club's day
  (`INV-DATE-019`), the person-night guard (`INV-CAP-013`), the hosting and
  supervision rules, and `checkCapacityForGuestRanges`, an exclusive hold
  included (`INV-CAP-021`).
- **A row that does not fit is refused and writes nothing** but its refusal.
  The import never stamps `capacityOverriddenAt`; the settle body's own manual
  refusal (`INV-PAY-040`) is a second wall behind it.
- **The preview and the writer share one planner** (`planBookingImport`): the
  same member match, date reader and capacity function, worked in file order
  against the beds already held plus the earlier rows, so the preview never
  promises a row the writer would refuse for a reason it could have seen.
- **A Booking Ref imports once per lodge**, across every batch: checked under
  the lodge lock and backed by the partial unique index on IMPORTED rows.
- Proven by `booking-import-plan.test.ts`, `booking-import-plan-decisions.test.ts`
  and `booking-import.realdb.test.ts`.

### INV-CAP-041

- **Waitlist positions are derived on read from offer order, never stored**
  (#5402, owner decision 22 Nov 2026). `src/lib/waitlist-queue.ts`
  owns the queue: the candidate filter (`WAITLISTED`, at least one open
  destination, "No emails" off, half-open overlap), join order `(createdAt, id)` and
  own-lodge versus cross-lodge ordering `processWaitlistForDates` walks. Every
  screen, API field, email and audit row that shows a position reads it
  through `getWaitlistPositions` (one booking: `getWaitlistPositionOf`) or
  `getDisplayedWaitlistPositions`.
- **The number:** one plus the opportunities the offer pass would consider
  before the entry's own if a bed freed at its lodge on all its nights. Under
  `MERGED` that includes older entries from other lodges that named this
  lodge; under `OWN_LODGE_FIRST` it does not. Offered, silenced
  (`INV-LOCKOUT-060`) and inactive-lodge entries show none. `pausedReason`
  distinguishes a full pause from possible offers elsewhere: none for an entry
  with a promo code (`canOfferAtAnotherLodge`). Closing a lodge stops
  offers there only. Its entries keep their join time and count at open
  alternatives as above. Emails and audit rows at a closed lodge quote the
  place if that lodge alone reopened. It is an upper bound: a smaller party
  behind can be offered first. A lapsed offer changes no number: `INV-CAP-042`
  reorders only the pass re-offering that place.
- **`Booking.waitlistPosition` is retired.** No path writes a non-null value
  and none reads it; exits keep writing `null` until the column is dropped.
- **Reads take no lock.** A writer passes its own `tx` after its locks; a
  screen passes `prisma`. A quoted figure can be one place out when an
  unexcluded change commits at the same moment (a "No emails" flip, another lodge's opt-in under `MERGED`, two
  same-lodge creates); screens correct on the next read, nothing branches on
  it (`docs/CONCURRENCY_AND_LOCKING.md`).
- Guards: `waitlist-queue.test.ts`, `waitlist-position-census.test.ts`,
  `waitlist-queue-position.realdb.test.ts`.

### INV-CAP-042

- **A lapsed offer's place goes on down the queue** (#5410, owner decisions
  22 Nov 2026). `expireStaleOffers` passes all lapses to `orderWaitlistOffers`
  once per lapse, in join order. Each pass starts after that opportunity's
  join place in `INV-CAP-041` order, even after silencing or closure, then
  wraps. Other bookings that lapsed this run follow, then the lapsed
  opportunity itself. A queue of one is re-offered only at an open destination.
  A closed home does not prevent rotation or re-offer at an open alternate.
- **Only the opportunity at the offered lodge moves.** Under `OWN_LODGE_FIRST`,
  only the part that held the lapsed offer rotates. The other keeps its order.
  Lapses follow both parts (owner decision, 23 Nov 2026).
- **Nothing is stored.** Every other caller of `processWaitlistForDates` walks
  the plain order; the daily pass only puts the run's lapses last (`INV-CAP-045`). The lapsed booking keeps its join time and number.
- **Limits.** Offers hold no capacity (`INV-CAP-011`), so: a later, unrelated
  pass can offer a still-free place to a member who let it lapse; several
  lapses on the same nights can put out more offers than free beds (never more
  than were out before), and the second to confirm is told the place has gone.
  A member ahead of the lapsed one who has not had this offer is considered
  after those behind it, for that re-offer only. Two sweeps at once each know
  only their own lapses, so two members can be offered each other's places for
  one round; production runs one cron instance.
- **No lock changed.** Each pass takes the same locks in its own transaction
  (`INV-LOCK-001`, `INV-LOCK-002`); a pass that fails is counted and the rest
  run.
- Guards: `waitlist-queue.test.ts`, `waitlist.test.ts`,
  `cross-lodge-waitlist-processor.test.ts`,
  `waitlist-queue-position.realdb.test.ts`.

### INV-CAP-043

- **An offer's window runs from the email that tells the member** (#5433,
  owner decision D2, 23 Nov 2026). The offer email and the officers' alert are
  owed notices, recorded in the offer's transaction and sent after commit
  (`waitlist-offer-notices.ts`). A later sweep restarts the window before it
  sends, once per offer: a full window from that send, capped at the
  check-in date's start in club time (D6), never earlier than the deadline in
  force. The email states it. The first attempt never moves the window. No
  restart when no email can go: "No emails" (withheld counts as told), or a
  missing, placeholder or suppressed address (officers alerted). Under the
  waitlist wait left, no offer email goes.
- **Email unstarted, address emailable, offered lodge since switched off**
  (ALP-1221): the sweep sends nothing, returning the booking to `WAITLISTED`,
  place kept, not a lapse. On failure the notice stays owed.
- **The offer stays the same.** The restart moves only
  `waitlistOfferExpiresAt`; `waitlistOfferedAt` keys the markers, the email's
  event key and the "same offer" check, so it is sent once. Told
  is read from that email's row after every send (`OfferEmailState`);
  undeliverable or unrecorded, officers hear once.
- **No "offer expired" email to a member never told**: the offer email's row
  not told, or, with no row, its notice still owed or past its cut-off unsent.
  The lapse is otherwise unchanged (`INV-CAP-042`). Officers get one owed
  alert instead (D5, 24 Nov 2026), through the offer email's once-ever claim, so
  the two go once (twice if both sent-stamp writes fail).
- **Locks.** Restart or put-back: its own transaction, lock(1), then own and
  offered lodges' keys (`INV-LOCK-002`). The restart's claim is guarded on
  status, offer and original deadline; lost, it sends nothing.
- Guards: `waitlist-offer-window.test.ts`,
  `waitlist-offer-window-restart.test.ts`, `waitlist-offer-notices.test.ts`,
  `waitlist.test.ts`, `waitlist-owed-notices.realdb.test.ts`.

### INV-CAP-044

- **Once a waiting member's first night has passed, the waitlist offers only the
  nights left** (ALP-1269, #4480). A
  night has passed when the club's day is after it (`INV-DATE-002`). `createdAt`
  never moves (`INV-CAP-041`).
- Offers, accepts, hand confirms and approvals shorten through
  `waitlist-nights-left.ts`. Guests with none left leave.
- **A past night is never charged.** Offers, accepts and hand confirms reprice
  the nights left (`INV-CAP-012`); one without a price is not offered or
  booked. A finished stay is never offered; an officer may confirm it by
  hand, whole (#1723).
- **Never booked unseen.** If another night passes before the accept, or the
  member names another check-in, or none if shortened, nothing is booked:
  the offer and deadline stay (`OFFER_NIGHTS_CHANGED`, with nights,
  price). Paying later keeps the accepted price.
- **Review before payment:** a paying party with an undecided child's night (`INV-HOST-055`), or open review, at its
  own lodge waits in `AWAITING_REVIEW`; elsewhere any such night waits.
  **Approval, parked or not, never reprices.** Passed nights come off, valued as an edit does (`INV-MOD-028`): sold prices and accepted codes stay,
  never above the accepted total or below $0. Codes keep whom they reached, and
  take off the nights left what they did then or do now, whichever totals
  more.
  Excess credit returns; $0 is booked, or refused without a bed. If the price
  would fall, an invoice, bank transfer or payment refuses it. A stay
  finished while waiting is refused; one finished at hand confirm is approved
  whole.
- `waitlistRequestedCheckIn` keeps the arrival for promo eligibility.
- **The minimum stay is each club's or lodge's setting** (`INV-CONFIG-001`):
  `WaitlistMinimumStayPolicy`, lodge over club over the default, the nights
  asked for. Accept reads only the offer's stamp. Force-confirm never
  checks it. See `INV-CAP-046`.
- Guards: `waitlist-nights-left.test.ts`,
  `waitlist-nights-left.realdb.test.ts`,
  `waitlist-accepted-price.test.ts`, `waitlist-review-approval.test.ts`,
  `waitlist-minimum-stay-policy-route.test.ts`.

### INV-CAP-045

- **A night passing starts one offer pass per lodge per club day** (ALP-1325).
  It frees no bed, so nothing else would offer the nights left
  (`INV-CAP-044`) to an entry whose full nights have all gone.
- **Who starts it:** the waitlist job, last, on each run. It looks for entries
  still waiting with a passed night and a night left, by the club's day
  (`INV-DATE-002`), on every such day, not only the first. Each open lodge they
  could be offered, own or alternate, gets a pass from today to the latest
  check-out. No such entry, no pass.
- **Once a day.** `claimWaitlistDayPass` moves the lodge's `WaitlistDayPass` row
  to today inside the pass's transaction, under its locks. A lost claim offers
  nothing. Claim and offer commit together: a failed pass records nothing and the
  next run tries again. It fails the job's run, unless pricing caught the
  database error. A closed lodge, or the waitlist switched off, records nothing.
  A missed day is not made up.
- **For its own lodge's places**, in `INV-CAP-041` order, with this run's lapses
  last (`INV-CAP-042`). A visitor from another lodge is offered their own lodge
  first, if it has room (`waitlistDayPassOpportunities`). That spends the
  searched lodge's day, not the home lodge's, so no pass makes two offers; the
  entry has left the queue, so it is not offered twice.
- **Limits.** One pass makes one offer, so a second party waits for the next
  day. An offer holds no bed (`INV-CAP-011`), so another pass or a lapse in the
  same run, or the next day's pass, can offer the same bed to someone else; the
  first to accept gets it.
- Guards: `waitlist-day-pass.realdb.test.ts`, `waitlist-queue.test.ts`.

### INV-CAP-046

- **No waiting member is offered a stay the accept would refuse under the
  lodge's minimum stay or paid-up-adult rule** (ALP-1327, #4480). The offer pass and
  both accepts ask one function, `waitlistStayRefusal`, about the lodge offered.
- **A refused entry is skipped, not changed.** The pass tries the next person.
  The entry keeps its `createdAt` (`INV-CAP-041`) and its other lodges, and is
  considered again on every later pass. Rules, age tiers and who is paid up are
  read once for a pass, not for each person (`waitlistRuleReads`).
- **The accept asks afresh**, outside its transaction, because a rule can change
  while an offer is open. A refusal returns the entry to `WAITLISTED`, place
  kept, and starts no pass.
- **The minimum stay** counts the nights `INV-CAP-044` says. It is waived only
  for an entry whose `createdById` is set, and only at its own lodge. Joining sets
  it when an officer books for a member: they may have allowed a short stay there,
  and said nothing about other lodges. Nothing compares it with the owner, so it
  survives a merge of the two records. Deleting that record clears it.
- **The paid-up-adult rule is never waived** (`INV-LOCKOUT-015`,
  `INV-LOCKOUT-024`). At another lodge it is judged on the consent the new booking
  will hold (`INV-GUEST-021`).
- **They are told.** The booking page and the officer's Waitlist page name each
  open lodge that is blocked, and why, from the same function
  (`waitlistOfferBlocked`), and the member is emailed once (`INV-CAP-047`).
  Reading a page writes and sends nothing, and the reason never says whose subscription is unpaid. Joining greys out another lodge
  the stay is too short for, as a courtesy.
- **Not covered:** the hosting rule and overlapping stays can still refuse an
  accept. Force-confirm asks neither rule.
- Guards: `waitlist-stay-refusal.realdb.test.ts`,
  `waitlist-offer-blocked.test.ts`, `use-alternate-lodge-rules.test.tsx`.

### INV-CAP-047

- **A waiting member is emailed once for each lodge and rule that stops an
  offer** (ALP-1447, #4480): at the first offer pass that skips them under
  `INV-CAP-046`, whichever lodge started it and whether or not a bed is free, or
  when a refused accept really puts them back on the waitlist. Only the
  booking's owner is emailed.
- **Once is a row**, `WaitlistRefusalReceipt`, unique on booking, lodge offered
  and refusal code. It stands for an email sent, owed or failed for good: a rule
  lifted and brought back is not told again, and no pass can email in a loop.
- **An unsent email frees its receipt** when it was out of date (in one
  transaction with its notice or its retired copy) or withheld by "No emails"
  (at the next refusal). The next pass can then tell them.
- **Recorded where it happened**, in the pass's or the return's own transaction,
  under its locks. Only a new receipt owes a notice. A rollback or a lost claim
  leaves neither. An entry offered another lodge in the same pass records
  nothing, nor does one that could not move to that lodge: a promo code, or
  `INV-GUEST-021`. Limit: that lodge's access and rates are not asked.
- **Sent after the commit, while it is true.** The first send, the sweep and the
  retry job each ask `waitlistBlockedLodges` again; a retry also stops if the
  lodge, dates or rule it states have changed. If the unpaid-subscription setting
  or the age tiers cannot be read, the notice waits.
- **It names** the lodge, the dates and the rule, and says they keep their place.
  It never says whose subscription is unpaid, and says nothing of other lodges.
- "No emails" keeps an entry out of the pass (`INV-LOCKOUT-060`).
- Guard: `waitlist-refusal-notices.realdb.test.ts`.

### INV-CAP-048

- **Each waitlist offer has one entry in the in-app notification feed**
  (#5467), `MemberNotification`, keyed by kind, booking and the offer's
  `waitlistOfferedAt`. The offer pass writes it in the offer's own transaction,
  so neither is stored without the other.
- **It holds identity and read state only.** The deadline, lodge, dates, price
  and owner are read live from the booking and never copied: a window restart
  (`INV-CAP-043`) moves the deadline, and a member merge moves the owner. So
  nothing that restarts, accepts, lapses, returns or cancels an offer writes to
  it.
- **An entry counts only while its booking still holds that offer**
  (`waitlistOfferMovedOn`). A later offer has a new time, so a new entry.
- **The entry is not "told"** for `INV-CAP-043`: it changes no deadline, email
  or place in the queue.
- **The waitlist job keeps it up**, before its own work and without failing it.
  It gives an entry to any held offer without one (made before the table, or by
  the previous release during a deploy), and deletes entries over 30 days old
  whose offer is no longer held. An offer past its deadline and not yet lapsed is
  still held, because a restart can revive it.
- **No foreign key and no member column.** The write locks no other row inside
  the offer's transaction, and deleting a booking leaves an entry for the job to
  delete.
- Limit: nothing shows an entry yet.
- Guards: `member-notifications.realdb.test.ts`, `member-notifications.test.ts`.

### INV-LIFE-062

A `HutLeaderAssignment` may additionally hold ONE bed (`bedId`), which makes it
a **custodian occupancy** (#2286). The invariants:

- **Optional and inert by default.** With no bed and no custodian tick an
  assignment is a role only, with zero capacity effect — every cron row. A
  ticked bedless custodian is counted (`INV-DATE-030`); only a held bed reaches
  an allocation consumer.
- **One explicit lodge owns the interactive workflow.** The hut-leader admin
  assignment list, uncovered dates, occupancy overlay, eligible guests,
  existing coverage and create all carry the same validated lodge id. The create
  refuses an omitted lodge before member lookup. Club-wide dashboard coverage is
  still valid, but its caller must opt into an explicit `all` scope rather than
  obtaining it by omission.
- **Inclusive night semantics.** The hold covers the night of every date from
  `startDate` to `endDate` **inclusive**, never the half-open booking envelope.
  The bed is bookable again for the night after `endDate`. (The custodian
  exception `INV-DATE-009` names; the held bed is the stay, so `INV-DATE-030`'s
  refusal does not apply.)
- **Counted as an occupant, never as a smaller lodge.** The capacity engines add
  the per-night custodian **count** to `occupiedBeds` rather than reducing
  `lodgeCapacity`, so `occupiedBeds + availableBeds === lodgeCapacity` still
  holds on every night. It is a count, never a boolean: two custodians handing
  over on different beds subtract two.
- **No booking, no allocation row, no guest.** A custodian is not a
  `BookingGuest`, so they are structurally absent from the chore roster, the
  booking rows and the display occupancy counts. They may still make an ordinary
  booking of their own anywhere, including at the same lodge, and capacity then
  correctly counts both their held bed and their booked bed.
- **Two assignments may never hold the SAME bed on an overlapping night.** The
  one-day handover overlap assignments already permit is allowed only on
  different beds; the same-bed case is refused at create and update.
- **A whole-lodge hold and a custodian never contend.** The hold reserves the
  *bookable* lodge; the custodian's bed sits outside that pool. Neither refuses
  the other, and the ADR-001 held-night pin is unchanged.
- **Exclusion is enforced in application code, never by a database constraint**
  (owner decision 28 Jul 2026, option (a)). Two things make that safe, and both
  are required:
  1. **Every** `BedAllocation` write path that places a guest on a bed re-reads
     the live holds **on the same client, immediately before the write**, and
     refuses or drops what would land on one: the manual funnel
     `allocateBedNightWithLocksHeld`, the range assign's `CUSTODIAN_HOLD` classification,
     `runAutoBedAllocation`'s in-transaction re-filter, and the lifecycle
     reconcile's write-time re-filter (`dropRowsOnCustodianHeldBedNights`). A
     read at plan time alone is NOT enough — a reconcile is routinely called
     post-commit, so a hold committed between the plan and the write would
     otherwise be written over.
  2. Every placement transaction this code **opens itself** takes the per-lodge
     advisory lock (`acquireLodgeCapacityLock`) as its first statement, sorted
     when it can span several lodges, so that re-read and the write serialise
     against the hold writer, which takes the same key. A reconcile running
     inside a CALLER's transaction inherits that caller's lock discipline
     instead of adding a key to an ordering it does not control; its write-time
     re-filter still runs on that client.

  `custodian-write-path-contract.test.ts` fails CI when a new write
  path appears undeclared — including a SECOND write added to a file already on
  the list, which each site's declared occurrence count catches — and asserts
  point 2 as an ORDER over each self-wrapping writer's own body rather than as a
  symbol present somewhere in its module (#2688). `CUSTODIAN_BED_CONFLICT` on the
  allocation board surfaces any row that got through anyway.
- **A held bed cannot be deactivated or deleted**, nor can its room, while the
  hold exists (`onDelete: Restrict` is the FK backstop behind the app guards).
- **Minor privacy.** A minor-age custodian is never individually named on the
  lobby display at any name-display granularity; the slot shows the role word
  alone.

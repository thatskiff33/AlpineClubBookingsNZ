# Lodge Scoping Contract

This contract records which data is lodge-scoped, which stays club-wide,
and the rules service code must follow. Update this file before changing
the scoping of any model, the same way `finance-dashboard/data-contracts.md`
is updated before metric definitions change.

## Lodge-Scoped Models

These carry a required `lodgeId` after phase 2 (see ADR-001 for migration
sequencing):

| Model | Scoping | Notes |
| --- | --- | --- |
| `LodgeRoom` | direct `lodgeId` | `name` unique per lodge, not globally |
| `LodgeBed` | via `LodgeRoom` | no direct FK |
| `BedAllocation` | via room/booking | no direct FK |
| `Locker` | direct `lodgeId` | `name` unique per lodge; lockers gain a lodge link for the first time |
| `Season` | direct `lodgeId` | lodges may have different season windows |
| `MembershipTypeSeasonRate` | via `Season` | keeps `[seasonId, membershipTypeId, ageTier]` uniqueness. Replaced the boolean-keyed `SeasonRate` at E4 (#1930); `SeasonRate` itself was dropped by `20260721120000_contract_drop_season_rate` (#2129 step 2) |
| `Booking` | direct `lodgeId` | denormalised for capacity/availability query performance; always matches the room's lodge when a room is assigned. `waitlistOfferedLodgeId` (nullable) names the alternate lodge of a live cross-lodge waitlist offer (ADR-004) and never changes the entry's own lodge |
| `BookingWaitlistAlternateLodge` | direct `lodgeId` junction | ADR-004 cross-lodge waitlist opt-in: lodges a waitlisted member would also accept; rows only widen what the processor may offer |
| `WaitlistRefusalReceipt` | direct `offeredLodgeId`, and via `Booking` | the lodge that could not offer the waiting booking a place (`INV-CAP-047`), its own or an alternate; part of the unique key, so each lodge is told about once. Read only by booking, never filtered by lodge, and deleted with either |
| `BookingGuest` / `BookingGuestNight` | via `Booking` | no direct FK |
| `BookingCreateRequest` | via `Booking` | which booking one press made (ALP-1093); looked up by who pressed and the key, never by lodge, so a repeat naming another lodge is refused |
| `BookingRequestPendingAdultReservationNight` | direct `lodgeId` | unnamed SCHOOL adult capacity, one count per request/night; always matches the held booking's immutable lodge, released with that hold (#3413) |
| `BookingImportBatch` / `BookingImportRow` | direct `lodgeId` | a paid-booking import is one lodge per batch (#5005); the row copies the batch's lodge so a Booking Ref imports once per lodge (`INV-CAP-040`), and each imported booking's own `lodgeId` matches it |
| `GroupBooking` | via organiser `Booking` | one group = one lodge (ADR-001 open question 1). Its `coverageInvalidationRevision` (#5239) belongs to the trip, not a lodge: one truncated fan-out invalidates sibling cover on every booking in the trip, which can only withhold |
| `ChoreTemplate` | direct `lodgeId` | roster generation filters by lodge |
| `LodgeSettings` | per-lodge row | converted from singleton |
| `BedAllocationSettings` | per-lodge row | converted from singleton |
| `BookingDefaults` | per-lodge row | converted from singleton |
| `BookingRequestSettings` | per-lodge row | converted from singleton |
| Lodge identity fields (`lodgeName`, `doorCode`, `lodgeTravelNote`) | resolve from `Lodge` (default lodge when no `lodgeId` is in scope) | dropped from the `EmailMessageSetting` singleton (migration `20260709130000`) |
| `MaintenanceReport` | direct `lodgeId` | a reported physical fault belongs to one building (#2780); `onDelete: Cascade` — a deleted lodge takes its fault history with it |
| `LodgeMaintenanceReportToken` | direct `lodgeId` (`@unique`) | one live QR-sign bearer token per lodge (#2780); rotating overwrites in place, `onDelete: Cascade` |
| `MaintenanceReportAnswer` | via `MaintenanceReport` | no direct FK; answers store the question label as asked, so they carry the report's lodge |
| `FoodOrder` | direct `lodgeId` | a food order is for one building's supplies (fork triyder/AlpineClubBookingsNZ#121); every list, total and both hut-leader rules (`foodOrderVisibility` and `canManageFoodOrder`: a hut leader sees and manages only orders at the lodges their access window covers today, owner decision on PR #5143) read it; ordering follows booking eligibility (`getEligibleLodgeIdsForMember`). `onDelete: Cascade`, like `MaintenanceReport` |
| `FoodOrderItem` | via `FoodOrder` | no direct FK; an item line carries its order's lodge |
| Model                                                              | Scoping                                                            | Notes                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LodgeRoom`                                                        | direct `lodgeId`                                                   | `name` unique per lodge, not globally                                                                                                                                                                                                                                                                                                                   |
| `LodgeBed`                                                         | via `LodgeRoom`                                                    | no direct FK                                                                                                                                                                                                                                                                                                                                            |
| `BedAllocation`                                                    | via room/booking                                                   | no direct FK                                                                                                                                                                                                                                                                                                                                            |
| `Locker`                                                           | direct `lodgeId`                                                   | `name` unique per lodge; lockers gain a lodge link for the first time                                                                                                                                                                                                                                                                                   |
| `Season`                                                           | direct `lodgeId`                                                   | lodges may have different season windows                                                                                                                                                                                                                                                                                                                |
| `MembershipTypeSeasonRate`                                         | via `Season`                                                       | keeps `[seasonId, membershipTypeId, ageTier]` uniqueness. Replaced the boolean-keyed `SeasonRate` at E4 (#1930); `SeasonRate` itself was dropped by `20260721120000_contract_drop_season_rate` (#2129 step 2)                                                                                                                                           |
| `Booking`                                                          | direct `lodgeId`                                                   | denormalised for capacity/availability query performance; always matches the room's lodge when a room is assigned. `waitlistOfferedLodgeId` (nullable) names the alternate lodge of a live cross-lodge waitlist offer (ADR-004) and never changes the entry's own lodge                                                                                 |
| `BookingWaitlistAlternateLodge`                                    | direct `lodgeId` junction                                          | ADR-004 cross-lodge waitlist opt-in: lodges a waitlisted member would also accept; rows only widen what the processor may offer                                                                                                                                                                                                                         |
| `WaitlistRefusalReceipt`                                           | direct `offeredLodgeId`, and via `Booking`                         | the lodge that could not offer the waiting booking a place (`INV-CAP-047`), its own or an alternate; part of the unique key, so each lodge is told about once. Read only by booking, never filtered by lodge, and deleted with either |
| `BookingGuest` / `BookingGuestNight`                               | via `Booking`                                                      | no direct FK                                                                                                                                                                                                                                                                                                                                            |
| `GroupBooking`                                                     | via organiser `Booking`                                            | one group = one lodge (ADR-001 open question 1). Its `coverageInvalidationRevision` (#5239) belongs to the trip, not a lodge: one truncated fan-out invalidates sibling cover on every booking in the trip, which can only withhold |
| `ChoreTemplate`                                                    | direct `lodgeId`                                                   | roster generation filters by lodge                                                                                                                                                                                                                                                                                                                      |
| `LodgeSettings`                                                    | per-lodge row                                                      | converted from singleton                                                                                                                                                                                                                                                                                                                                |
| `BedAllocationSettings`                                            | per-lodge row                                                      | converted from singleton                                                                                                                                                                                                                                                                                                                                |
| `BookingDefaults`                                                  | per-lodge row                                                      | converted from singleton                                                                                                                                                                                                                                                                                                                                |
| `BookingRequestSettings`                                           | per-lodge row                                                      | converted from singleton                                                                                                                                                                                                                                                                                                                                |
| `ServerNzSettings`                                                 | club-wide singleton (`id = "default"`)                             | NOT converted to a per-lodge row, deliberately: one club holds ONE connection to the central server (one base URL, one API key, one sync cursor), and the registry it exchanges is a list of other CLUBS rather than of this club's buildings. A per-lodge row would imply a lodge could sync independently, which the central server has no concept of; the one per-lodge fact it does hold, which of ITS lodges a club lodge is (`Lodge.centralLodgeId`, triyder/AlpineClubBookingsNZ#62), lives on `Lodge` |
| `Organisation` (a school)                                          | club-wide, no `lodgeId`                                            | a school books across the club's lodges and has one Xero contact; its own email and phone, corrected by `/api/admin/organisations/[id]/contact` (#5245), are not lodge-scoped either |
| Lodge identity fields (`lodgeName`, `doorCode`, `lodgeTravelNote`) | resolve from `Lodge` (default lodge when no `lodgeId` is in scope) | dropped from the `EmailMessageSetting` singleton (migration `20260709130000`)                                                                                                                                                                                                                                                                           |

## Privacy hosting disclosure

`PrivacyHostingSettings` is club-wide (`id = "default"`): one deployment serves
one club, and the hosting provider and storage locations describe that
installation, including backups across all lodges. It has no lodge key.

## AI app connections (ALP-653)

`McpClient`, `McpGrant`, `McpAuthCode`, `McpToken` and the `McpSettings`
singleton (`id = "default"`) are club-wide and have no lodge key. A connection
is a way of signing in as a member, and a sign-in has no lodge. Each action a
connection runs is scoped by the route it calls, exactly as for a browser
(`INV-MCP-007`).

## Privacy retention

`PrivacyRetentionSettings` is a club-wide singleton (`id = "default"`). Email
logs, applications and member identity are club-wide; retention previews and
jobs cover all lodges while preserving booking and financial lodge references.
The `{{email-log-retention}}` page token reads this same club-wide policy; it
takes no lodge parameter.

## Member money journal (#4513)

`MemberMoneyEvent`, `MemberMoneyJournal`, `MemberMoneyObligation`,
`MemberMoneyApplication`, `MemberMoneySourceLink`, `MemberMoneySourcePosting`,
`MemberMoneyRefundReservation`, `MemberMoneyRefundReservationRelease`, `MemberMoneyExportManifest`,
`MemberMoneyExportCoverage` and `MemberMoneyExportCoverageRelease` are club-wide economic
records: one receipt may cover several lodges. An export manifest names its
booking, which identifies the lodge; a combined group invoice's manifest names
the organiser's booking, and its children's lodges are frozen in its mapping. A reservation names its obligation
and its funding batch, which identify the booking; an application batch names
one booking and takes that booking's Payment row. `MemberMoneyLine` carries optional
`bookingId` and `lodgeId` dimensions with RESTRICT foreign keys and no update
cascade. A booking dimension requires its actual lodge (checked on insert).
Non-booking money can have a lodge dimension or be club-wide. No default lodge
is silently assigned. `MemberMoneyEvent.actorMemberId` is an actor snapshot, as
on the booking ledger. A leg's or obligation's debtor (one member or one
organisation) is not: it says whose balance the row moves. A member merge
leaves posted journal rows untouched and moves the merged-away member's open
balances to the survivor by an explicit journal transfer with an audit trail
([decision D4](../design/member-money-ledger.md#d4-member-merge-transfer-open-balances-explicitly);
posted from M3 on, for charges (M3), refunds owed (M4) and member credit (M5);
M1 posts nothing). The booking ledger's `BookingLedgerLine.lodgeId` and
`bookingId` keys are RESTRICT both ways as well (#4514, `INV-MONEY-043`): a lodge
or booking a line names can neither be deleted nor re-keyed.

M4b receipt adapters scope every settlement line, application read and residue
transfer by the Payment's immutable booking id. Receipt legs carry that booking's
actual lodge; no default-lodge lookup occurs. The owner-run receipt census spans
all R01 bookings across lodges; each catch-up transaction locks only its Payment.

## Xero cash credits (#5204)

`XeroCashCredit`, `MemberCreditCashAllocation` and `MemberCreditCashReturn`
are club-wide. A `XeroCashCredit` is a snapshot of one overpayment or
prepayment in the club's one Xero organisation: money a contact paid the
club, not any lodge. A cash allocation names its booking as a bare id, the way
`MemberCreditNoteAllocation` does, and the booking carries the lodge. A
return row names a credit restoration and a slice, which identify the same
booking. None of the three gets a `lodgeId`.

## Xero GST-override pause (#5208)

`XeroTaxOverrideMismatch` is club-wide: one row records a Xero invoice or
credit note (#5473) whose returned line tax differs from the journal's tax the app sent, and any
uncleared row pauses the overrides for every lodge, because the club has one
Xero organisation and one GST return. A row names its booking, which
identifies the lodge, but carries no lodge key and is never filtered by one.

## Xero grouping by subscription category (#5476)

`XeroSubscriptionCategoryGroup` is club-wide: it maps a club-wide
`SubscriptionCategory` to a contact group in the club's one Xero
organisation, beside the club-wide `XeroContactGroupRule` and
`XeroGroupingSettings`. A member's group follows their category, which has
no lodge, so the row carries no lodge key and is never filtered by one.

## Club-Wide Defaults With Per-Lodge Overrides

`CancellationPolicy`, `MinimumStayPolicy`, and `BookingPeriod` gain a
nullable `lodgeId` (ADR-001 resolved question 3). Resolution rule: rows
with null `lodgeId` are the club-wide defaults; if any rows exist for a
lodge, that lodge uses its rows instead of — never merged with — the
club-wide set for that policy type. Service code resolves a lodge's
policy through one shared helper so the replace-not-merge rule cannot
drift between the three policy types.

The cancellation reader `loadCancellationPolicy(checkIn, lodgeId)` takes the
lodge as a required argument (#4946): a caller holding a booking passes the
booking's lodge, and only a caller with no lodge at all passes `null` for the
club default. The member booking page, the wizard's policy check
(`GET /api/booking-policies/check`, which now also returns the schedule rows)
and the cancel flow all read the same lodge's schedule.

`WaitlistMinimumStayPolicy` (`INV-CAP-044`) is one answer, not a list, so it
follows a narrower rule: one row per scope, unique on `scopeKey`. A lodge's own
answer wins, then the club's, then the built-in default. A lodge row holding a
null `basis` follows the club; a CHECK refuses null on the club's row. It is not
a `LodgeSettings` column, because one unlinked legacy row there can serve several
lodges. `resolveWaitlistMinimumStayBasis` is the only resolver, and the waitlist
asks it for the lodge being **offered**, not the lodge the member asked for.

`WaitlistDayPass` (`INV-CAP-045`) is a record, not a setting: at most one row per
lodge, keyed by `lodgeId`, holding the club day its daily waitlist pass last ran
for. It has no club-wide row, goes when the lodge is deleted, and is not part of
a configuration export.

`LodgeInstruction` follows the same rule per document key (delivered
2026-07-03): null-`lodgeId` rows are the club-wide OPEN/CLOSE/DAY_TO_DAY
documents, and a `[lodgeId, key]` row replaces the club-wide document of
that key for that lodge — never merged. Readers resolve through
`getSanitizedLodgeInstructions(lodgeId)`; the kiosk surface derives its
lodge via `resolveKioskLodgeId`, and the admin editor edits one partition
at a time (omitted `lodgeId` means the club-wide partition, not the
default lodge) with an explicit `remove: true` flag to drop an override.
On the member reader (`GET /api/lodge-instructions?lodgeId=`), a hut leader
may only request a lodge they hold a current/upcoming assignment for
(assignment lodge set); an out-of-set `lodgeId` is `403`. Admins may request
any lodge. This keeps a lodge A hut leader from reading lodge B's
operational documents (which may carry door/emergency access details).

## Optional Lodge Restrictions

- `PromoCode`: restricted via a `PromoCodeLodge` junction table (phase 6),
  because a promo may apply at several lodges but not all. No junction
  rows = redeemable at every lodge.
- Member booking eligibility and lodge-operational staff access share the
  `MemberLodgeAccess` junction table (delivered in phase 4) with a `kind`
  enum. `BOOKING_RESTRICTION` rows mean the member may book only the
  listed lodges; no rows is default-open. Enforcement lives in the
  booking service (`assertMemberMayBookLodge`), and the same eligibility
  check (`isMemberEligibleToBookLodge`) also gates the read-side
  availability/pricing surfaces so a restricted member cannot discover a
  forbidden lodge's data: `/api/availability`, `/api/availability/check`,
  `/api/bookings/quote`, and `/api/bookings/rooms` return `403` when a
  restricted lodge is named, except for the officers described at the end of
  this entry. `/api/bookings/rooms` also has a no-`lodgeId`
  mode that lists room config across lodges; that listing is **filtered** to
  the member's eligible lodges **and to lodges that are still `active`** (empty
  when none match) rather than returning
  `403` — a listing omits what the member cannot see. Both the named-lodge
  gate and the listing filter derive from `getEligibleLodgeIdsForMember`
  (which `isMemberEligibleToBookLodge` also derives from), so the two are the
  same eligibility set by construction. Those two modes serve **discovery**:
  a member choosing where to book. They are not the right shape once a booking
  exists — see the booking-scoped read below. **No production surface asks the
  no-`lodgeId` mode any more** (#2664, create side): the booking wizard always
  names the lodge it is booking, because `LodgeSelect` normalises even a
  single-lodge club to a concrete id on the wizard's opening step. It used to
  fire the unscoped request on every mount while waiting for that
  normalisation, and — with no cancellation guard on the effect — a reply
  landing after the one that superseded it left the wrong lodge's rooms in the
  "Preferred room (optional)" picker for the rest of the session, where
  `resolveBookingLodgeId` (`booking-create.ts:153-174`) would then refuse the
  choice. Two consequences are worth stating rather than leaving implicit.
  First, that mode's filter was `Room.active` and the member's booking
  restrictions — **not** the lodge's own `active` flag — so until #2727 an
  unrestricted member's cross-lodge listing included archived lodges' rooms,
  which is why it was never safe to describe as "the lodges this member may
  book". It is now filtered on `Lodge.active` as well, in both eligibility
  shapes (a default-open member's club-wide listing, and a restricted member
  whose `BOOKING_RESTRICTION` rows name a lodge archived afterwards), because
  eligibility and service state are different questions and a discovery listing
  must ask both — that exclusion is part of what retaining the mode means, and
  is stated as a rule in `INV-INT-016`. The named-lodge mode is unchanged and
  still answers for a lodge the caller names explicitly, archived or not: naming
  a lodge is not discovery. Second, the
  wizard now offers **nothing** while its selection is null, and that null is
  permanent when `/api/lodges` is down or a club's only lodge is inactive (that
  route filters `active: true`, while `getDefaultLodgeId` deliberately falls
  through to a lodge of any state). Offering nothing there is the deliberate
  choice: a client that cannot know which lodge the server will stamp on the
  booking must not guess at an optional preference. The unscoped mode is
  retained **because consumers outside this repository need it** — see
  `INV-INT-016`. It is the pre-multi-lodge signature, and forked booking wizards
  and external integrations still call it that way, so requiring `lodgeId` would
  break them for no internal gain; the eligibility filtering is what makes
  retaining it safe, not the reason for retaining it. (An earlier revision of
  this sentence said the opposite — "retained as an eligibility-filtered
  discovery contract, not because a client needs it" — which reads as an
  invitation to delete a branch a fork depends on.) No client in `src/` may use
  the mode, which is a separate rule and is pinned by a test; see
  `INV-INT-016`. Admin on-behalf bookings and quotes
  bypass it as the audited override path. `/api/availability` and
  `/api/availability/check` also skip it, as plain reads that write no audit
  row, for anyone holding `bookings:view`, whoever the stay is for (ALP-1184,
  ALP-1187): the booking desk's calendar reads the first and the desk does not go
  past the dates without the second, and the officer's own restriction says
  nothing about where they may book others. An AI app connection acts as the member
  only, so it is still refused. Both reads take the rule from
  `refuseRestrictedLodgeAvailability`. The officer's own booking is still
  refused by the quote and the create. `STAFF` rows bind a kiosk account to its lodge;
  exactly one grant binds, zero grants fall back to the default lodge, and
  **two or more grants are ambiguous and denied** (`getStaffLodgeBinding`
  returns `{ kind: "ambiguous" }`; `resolveKioskLodgeId` throws
  `AmbiguousKioskLodgeError` and every kiosk data route maps it to a clean
  `403` via `kioskLodgeAuthErrorResponse`, while PIN login returns `403`
  directly, rather than serve the default lodge's data on the wrong property).
  Hut-leader assignments carry their own `lodgeId` and PINs match only at
  the bound lodge's kiosk. `ADMIN` access is club-wide and never
  lodge-filtered.
- **Editing a booking that already exists is scoped by that booking, not by
  the editor's own eligibility** (#2664). A booking already has a lodge and the
  server owns it, so a read that feeds an editor on that booking derives its
  lodge from `Booking.lodgeId` server-side and authorises on the booking's own
  boundary — never from a client-supplied `lodgeId`, and never from the caller's
  personal `isMemberEligibleToBookLodge` result. The requested-room picker is
  the worked example: `GET /api/bookings/[id]/requested-room/options` resolves
  the booking, refuses anyone who is not its owner, a Full Admin, or a
  `bookings:edit` Booking Officer, and returns only **that lodge's active
  rooms**. Reusing the discovery-shaped eligibility here got it wrong in both
  directions — it offered another lodge's rooms to a member eligible for both (a
  choice `writeRequestedRoom()` then refused under its lock, so the control
  looked broken), and it filtered a Booking Officer's choices by that officer's
  own booking restrictions even though their write runs under `bookings:edit`.
  The writer's same-lodge validation stays authoritative regardless: the scoped
  read is UX correctness, not a substitute for the write guard.
  One consequence is deliberate and worth stating plainly: a member who owns a
  booking at a lodge they are **later** restricted away from can still read that
  booking's room names through this route, where the discovery endpoint would
  now filter them out. That is correct. `writeRequestedRoom()` never consults
  `assertMemberMayBookLodge`, so the member can still change the requested room
  on the booking they already hold — and refusing the read while permitting the
  write would recreate the exact broken control this contract exists to remove.
  A booking restriction governs making NEW bookings, not operating one the club
  already accepted. Any future read added under this rule inherits the same
  reasoning: match the read to the write it feeds, not to the discovery gate.
- **The admin bed-allocation board obeys the same rule when a booking is named**
  (#2678). `GET /api/admin/bed-allocation` still supports a genuine club-wide
  mode — `ADMIN` access is club-wide and never lodge-filtered, so an omitted
  `lodgeId` legitimately means "the whole club" and that is unchanged. Since
  #2701 that mode is **deliberately selectable and read-only**; see the entry
  below. But when the request names a `bookingId`, the lodge comes from that
  booking's `Booking.lodgeId` server-side and a contradicting `lodgeId` on the
  query string is **refused** (#2701 — it used to be silently ignored, as
  `requested-room/options` still does; the divergence and its reason are in the
  entry below). This was the last booking-scoped read still taking its lodge
  from the caller, after #2673 (the requested-room picker) and #2677 (the
  booking wizard).
  The path that made it worth fixing was not a hand-crafted request. Because
  `ADMIN` is club-wide, a caller pairing booking A with lodge B learned nothing
  they could not have asked for outright, and every cross-lodge write was
  already refused (`assertGuestAndBedForAllocation`, and `LODGE_MISMATCH` in
  `bed-allocation-move.ts`). The reachable problem was that
  `AdminBookingToolsCard` deep-linked the board with `bookingId` and **no**
  `lodgeId`, so an admin two clicks from a booking page landed on a club-wide
  board focused on that booking, whose four bed pickers — the bucket "Select
  bed", the allocation chip's "Move to bed", drag-and-drop onto a cell, and
  `BedRangeAssignDialog` — all offered every lodge's beds for that booking's
  guests. Offer-then-refuse is the same broken control #2664 is about.
  Two details are deliberate. The booking lookup does **not** filter on status:
  the lodge is a fact about the row whatever its status, and a cancelled
  booking's board still has to be readable, while `focusedBooking` keeps its own
  stricter allocatable/non-deleted filter for the window it snaps onto. And an
  unresolvable `bookingId` changes nothing — the caller's own scope still
  applies, because a stale deep link must not turn a valid board load into an
  error.
  `BookingBedAllocationPanel.lodgeId` is now `string`, not `string | null`. It
  was safe only because its single caller passes `booking.lodgeId`, a NOT NULL
  column; the nullable type invited a future caller to turn a booking-scoped bed
  picker into a club-wide one with nothing to catch it.
  **The client half is load-bearing and is now pinned.** Server-side derivation
  reaches the board only because the board names the booking on its own request
  (`admin/booking-desk/bed-allocation/page.tsx`, `fetchDashboard`); delete that one line and
  every server-side test still passes while the four pickers go club-wide again,
  so `src/lib/__tests__/bed-allocation-board-booking-scope.test.tsx` asserts it
  directly.
  **A focused booking pins the lodge, so choosing another lodge drops the
  focus.** Because the API does not take its scope from a `lodgeId` sent beside
  a `bookingId`, an
  admin who arrived on the deep link and then picked a different lodge from the
  board's own selector would have been served the _booking's_ lodge under a
  selector reading the lodge they chose. The board therefore clears the focused
  booking when the admin replaces one non-null lodge with a different one — the
  "Focused booking" badge goes with it, so the change is visible. `LodgeSelect`'s
  own `onChange` calls are deliberately excluded — they are not the admin
  browsing away, and the outage case is precisely the state in which derivation
  from `bookingId` is the only thing keeping the board off a club-wide read.
  Since #2701 the component **reports** which it was (`source: "user" | "auto"`)
  rather than leaving the page to infer it from the values, which could not tell
  a default apart from a deliberate pick landing on the same lodge.
- **A failed lodge list is a state every lodge-scoped surface must be able to
  express, not just the bed board** (#2701). `useLodgeOptions` reports `failed`
  and `forbidden` beside its list, because an empty list used to mean three
  different things and `LodgeSelect` renders nothing below two lodges (ADR-002)
  — so on **twenty-two admin surfaces** a failed request looked exactly like a
  club with no lodges. That was never cosmetic: the selection normalises to `null`, and a
  `null` lodge was resolved server-side to the club's DEFAULT lodge, so the next
  thing the operator saved landed somewhere they were never shown. Eight ordinary
  editors could write to the default lodge that way, while work parties and promo
  codes could silently make a lodge-specific choice club-wide; two of those ten
  surfaces are money paths. Five more
  policy editors — default cancellation, minimum stay, booking periods,
  adult-member hosting and lodge instructions — treated the same unresolved
  `null` as club-wide, leaving club-wide reads and writes reachable. All fifteen
  edit surfaces now close their transport and action boundaries.
  The shared treatment is `LodgeOptionsUnavailableNotice` — one explanation and
  one working retry — plus, on each surface, suppression of the lodge-keyed
  fetch and of every write control while the scope is unknown. **The suppression
  is the half that matters**; a message alone leaves the wrong write reachable.
  A 403 is deliberately NOT described as an outage: `ADMIN_MEMBERSHIP` and
  `FINANCE_ADMIN` hold `bookings` and no `lodge` permission, so a refusal is
  their normal answer and a retry could only refuse again. A surface that must
  know a concrete policy partition still suppresses its downstream request and
  actions and explains that lodge access is needed; the bed board's separate
  read-only all-lodges exception is documented below.
  The five policy editors make a deliberate club-wide choice a settled
  `club-wide` state, distinct by construction from `resolving` and
  `unavailable`. They issue no policy GET until that settled state or a concrete
  `lodge` exists, and show no Edit, Save, Create, Remove, Delete or toggle action
  before then. Their shared behavioral test renders all five and proves that a
  cosmetic notice without the transport/action gate fails.
  Three surfaces are deliberately left to degrade quietly, and that is a
  decision rather than an omission: `reports`, the promo-redemptions panel and
  the public booking-requests panel already default to a genuine all-lodges
  read where every figure stays correct, so the lodge is a filter over content
  that stands alone. Forcing an error there would be worse than the ambiguity
  it removed.

  Quiet degradation means the DATA degrades quietly, never the LABEL (#2887).
  The original wording here — "the lodge picker is only an optional filter" —
  did not describe two of the three, and that is how the miss survived review:
  - the public booking-requests panel **has no lodge picker at all**. Its lodge
    identity is a per-row badge, and it was gated on `activeLodges.length >= 2`,
    which is also false for a failed or forbidden list. `/admin/booking-requests`
    is in the **bookings** area, and `ADMIN_MEMBERSHIP` and `FINANCE_ADMIN` hold
    `bookings: "view"` with no `lodge` entry, so for those shipped presets the
    badge was permanently absent while `lodgeName` sat in the payload — an
    officer pricing and approving a stay with no lodge on screen, on a mutation
    surface;
  - `reports` dropped its `occupancyScopeLabel` in the same states, so a
    club-wide occupancy figure became indistinguishable from one lodge's.
    `/admin/reports` is in the **finance** area, where `FINANCE_ADMIN`,
    `FINANCE_USER` and `ADMIN_MEMBERSHIP` all get a permanent 403 on the lodge
    list.

  **The root cause was NOT fixed there — it is #2925, and it is now delivered.**
  `GET /api/admin/lodges` required `lodge:view`, and `ADMIN_MEMBERSHIP` and
  `FINANCE_ADMIN` hold no `lodge` entry, so a 403 was their permanent answer and
  every admin surface that needs only the lodge NAMES lost content it does not
  need permission for. The fix is at the route, where one gate serves all
  twenty-two consumers:
  [Admin Lodge List Access And Payload](#admin-lodge-list-access-and-payload).

  They are also fixed at the surface, and the difference between the two is the
  point.

  The booking-requests badge no longer consults the lodge list at all. ADR-002's
  count rule is applied SERVER-side — `serializeBookingRequestForAdmin` takes
  the active-lodge count and nulls `lodgeName` below two — and the panel renders
  whatever name it is handed. A client cannot honestly apply a count rule using
  a list it may be forbidden to read, and counting client-side was wrong in both
  directions: too closed for the two presets above, and too open once this PR
  made the whole-lodge form always send the sole lodge id, which gives new
  single-lodge rows a real name.

  `reports` still decides client-side and fails OPEN on `failed`/`forbidden`
  only, labelling the occupancy scope "All lodges" when it cannot tell. Two
  honest limits on that: while the list is still LOADING the qualifier is
  absent, which is transient and read-only; and on a genuinely single-lodge club
  whose list is forbidden it says "All lodges" where ADR-002 would say nothing —
  accurate about the data, since the API does return all-lodge figures, but more
  verbose than the rule prefers. Fixing it properly needs a plurality signal on
  the reports payload, the same shape as the booking-requests fix. Recorded
  rather than guessed at.

  The census is exact, not “roughly twenty”. There are eighteen production
  `useLodgeOptions` call sites in the admin tree; the shared policy selector is
  used by five editors, so replacing that one call site with its five rendered
  surfaces gives **twenty-two admin consumers**. The member booking wizard is a
  twenty-third product consumer outside the admin tree and is listed separately
  because its failed-list response is governed by `INV-CAP-034`.

  A second exact census covers the eleven production consumers that fetch a
  lodge list directly rather than through `useLodgeOptions`: display builder,
  devices, reference, setup wizard and templates; the lodge list, lodge detail
  and lodge setup pages; the whole-lodge request form; lodge details panel; and
  notice audience picker. The census fails on an added or removed direct fetch
  so a new consumer cannot silently inherit default-lodge behaviour. It matched
  three exact literal spellings until #2887, which meant a consumer written as
  a template literal or with a query string was invisible to it; the match is
  now any `fetch` of the endpoint in any quote style, still anchored to a call
  or a named endpoint constant so route tables and prose do not register. Display
  authoring/preview and whole-lodge requests now require an explicit recovered
  lodge even for a single-lodge club. Devices, the lodge list and notice picker
  show an honest failed state with retry and suppress the affected create or
  audience controls; no non-OK response is rendered as “No lodges”.

  | Admin consumer(s)                                                                             |  Count | Failed-list treatment and reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | --------------------------------------------------------------------------------------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Bed-allocation board                                                                          |      1 | Required explicit error/retry; no dashboard request. A lodge-forbidden viewer gets the separately labelled read-only all-lodges board.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
  | Admin booking on behalf                                                                       |      1 | Required visible warning and an always-visible lodge name. The admin may continue through the form, but the strict create boundary refuses an unknown lodge instead of defaulting it.                                                                                                                                                                                                                                                                                                                                                                                                                               |
  | Seasons, chores, lockers, hut fees, roster, hut leaders, rooms/beds, lodge capacity           |      8 | Required total settled-scope gate. Loading, failure, forbidden and successful-empty states issue no downstream GET and expose no action. Only a lodge id validated by the successful options response is transported.                                                                                                                                                                                                                                                                                                                                                                                               |
  | Work parties, promo codes                                                                     |      2 | Required total settled-scope gate. Their legitimate club-wide state is represented by an explicit sentinel, never inferred from an empty list; the same four unresolved states issue no downstream GET and expose no action. A list OUTCOME beats the sentinel, deliberately (#2887): both gate their lodge-RESTRICTION control on `lodges.length > 1`, and the options hook empties the list on a 403 and on any other failure, so treating the sentinel as an answer there would unlock the create while hiding the control that scopes it — a promo code redeemable at every lodge, a work party at every lodge. |
  | Default cancellation, minimum stay, booking periods, adult-member hosting, lodge instructions |      5 | Required policy gate. A deliberate club-wide choice or validated lodge is settled; resolving/unavailable states issue no policy GET and expose no policy action.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | Member lodge-access card                                                                      |      1 | Required error/access explanation; its lodge-access GET and every assignment control stop until options resolve.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | Lodge kiosk accounts                                                                          |      1 | Required explanation, because a failure hides the lodge-binding controls. The club-wide kiosk-account list remains valid and continues to load; create/rebind controls cannot appear without the real options.                                                                                                                                                                                                                                                                                                                                                                                                      |
  | Reports, promo-code redemptions, public booking requests                                      |      3 | Deliberate quiet degradation of the DATA, never of the label (#2887). Each already reads a genuine all-lodges dataset whose figures stay correct without the options. Reports keeps its occupancy scope qualifier and the public booking-requests panel keeps its per-row lodge badge in the failed/forbidden states — both of which previously vanished there, and the booking-requests panel has no picker to call an "optional filter" in the first place.                                                                                                                                                       |
  | **Total admin surfaces**                                                                      | **22** | Every consumer is classified; none silently treats a failed list as evidence that the club has no lodges.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

  The ten ordinary-editor transport gates are exercised through the real
  components in
  `src/lib/__tests__/ordinary-admin-lodge-scope-behavior.test.tsx`: all forty
  editor/state pairs (ten editors times loading, failed, forbidden and empty)
  assert zero downstream requests and no action. All ten exact action labels
  have settled-scope positive controls, so a misspelled matcher cannot make any
  negative group pass vacuously. Replacing a production guard with a no-op makes
  its negative cases fail.

  Stateful consumers have additional response-ownership rules. A capacity
  GET or PUT started for Lodge A cannot overwrite Lodge B after a selector
  change, including the success message. The member lodge-access card issues no
  grants GET in loading, failed, forbidden or successful-empty states and only
  renders populated grants after a successful two-lodge recovery. The member
  booking Dates step mounts neither its availability calendar nor any
  lodge-dependent read/write until its selected id belongs to the successful
  options response; retry returns to Dates, reloads the list and lets the selector
  establish a fresh concrete id. Seasons, chores, hut fees, lockers, roster and
  rooms/beds clear Lodge A rows and edit drafts synchronously when Lodge B is
  selected; late A reads and post-action refreshes cannot repopulate them, and a
  save keeps the scope it captured rather than pairing A data with B. The same
  sequence/abort ownership applies to lodge instructions and admin quotes.

  The ref that names the scope currently on screen is written in the COMMIT,
  never in the render body and never in a passive effect (#2887). A render-body
  write also moves for a render React abandons; a passive write lands after
  paint, leaving a window in which a late Lodge A response still reads A as
  current. Every one of the seven refs is therefore set in a `useLayoutEffect`,
  which `src/lib/__tests__/lodge-scope-committed-ownership.test.tsx` pins for
  each file — that test also carries the full reasoning and is the one home for
  it.

- **The board's lodge scope is five named states, the set is TOTAL, and `null`
  means exactly one thing** (#2701). It used to mean three: a deliberate
  club-wide view, a selector that had not resolved, and a failed
  `/api/admin/lodges` — and the board's four bed pickers were club-wide in all
  three, offering every lodge's beds in the two nobody chose. The states are
  `lodge`, `all`, `empty`, `resolving` and `unavailable`, decided in one place
  (`deriveBoardLodgeScope`), and everything on the page derives from which is
  active:
  - **`all` carries the reason it was reached** — `chosen`, or
    `no-lodge-permission`. `LodgeSelect` gained an opt-in `ALL_LODGES` sentinel
    option (`allowAllLodges`, set only by this page) that its normalising effect
    leaves alone. A single-lodge club never reaches it: ADR-002 still normalises
    to the sole lodge, sentinel or not.
  - **A 403 on the lodge list is not an outage.** `/admin/bed-allocation` is
    gated on `bookings`, and `GET /api/admin/lodges` then needed `lodge:view`.
    The shipped `ADMIN_MEMBERSHIP` and `FINANCE_ADMIN` presets hold
    `bookings: "view"` and no `lodge` entry at all, so for them the refusal was
    the normal answer and club-wide read-only was the only view they could have
    — the view they had before #2701. `useLodgeOptions` therefore reports
    `forbidden` separately from `failed`, and this board maps it to `all` /
    `no-lodge-permission` with its own banner. Collapsing the two handed those
    roles a permanent error and a retry that could only 403 again.

    **#2925 relaxed that route** (see
    [Admin Lodge List Access And Payload](#admin-lodge-list-access-and-payload)),
    so those two presets now get a real list here. The state and the banner stay: a
    club-edited or custom role holding `bookings: "view"` with `overview: "none"`
    is still refused, and `failed` is unchanged.
  - **`empty` is a real state.** A successful lodge list with no ACTIVE lodge is
    neither club-wide nor an outage nor a state that resolves; without it the
    board sat on a "Choosing which lodge to show" spinner for ever with Refresh
    disabled and no error.
  - **`resolving` fetches nothing.** The board asks for no dashboard at all
    until it holds a concrete lodge, a deliberate All lodges, or a focused
    booking that the server scopes for it — so the transient club-wide read on
    every direct visit is gone rather than tidied up.
  - **`unavailable` is distinguishable by construction.** With no options there
    is nothing to select, so All lodges cannot have been chosen; the page shows
    an error with a retry rather than a club-wide board. It is not an error
    message bolted onto an ambiguous state.
  - **`all` is READ-ONLY.** Every allocation control that needs a concrete lodge
    — the four bed pickers, Run Auto Allocation, Approve Visible (which used to
    approve the whole club's visible window with no lodge at all), Reset
    allocations, Remove allocation and the preferences section — is disabled,
    with one explanation at the top of the board and the same sentence as each
    control's tooltip. `Remove allocation` in particular was a clickable silent
    no-op without a lodge, since its handler simply returned.
- **A booking deep link lands on that booking's own lodge, and the server is
  what says so** (#2701). `GET /api/admin/bed-allocation` echoes
  `scopedLodgeId` — the lodge it actually scoped to, null for a deliberate
  club-wide read — and the board adopts it while a booking is focused. The
  field is read tolerantly: an old-colour payload during a deploy drain carries
  none, which reads as "the server did not say", never as a club-wide answer.
  **While a booking is focused, `LodgeSelect`'s default is held off entirely**
  (`deferDefaultSelection`), not merely until the first payload arrives. This
  is load-bearing and it is the single most important line in the whole change,
  so it is worth stating why in full. The ADR-002 normaliser fires whenever
  fewer than two ACTIVE lodges are offered, and that effect runs even though the
  same condition makes the component render nothing. Left running it overwrites
  the lodge the server just derived — which changes the scope key, refires the
  request, re-adopts, and loops: a reviewer measured **62 dashboard reads in
  about a second**, paced by round trips, so React never sees a synchronous
  cycle, nothing crashes, and the only symptom is a flickering page hammering
  the database for as long as the tab is open. Any club with fewer than two
  active lodges reached it, including a **successful but empty** list, which
  does not even raise the error banner.
  The same overwrite is what fires the 409 below on honest navigation. A booking
  at a **deactivated** lodge is filtered out of the options, so the normaliser
  substitutes the surviving active lodge and pairs it with the booking — on the
  exact URL `AdminBookingToolsCard` builds. And because the deferral used to
  clear on any dashboard error, a single transient 500 was enough to convert a
  recoverable blip into a permanent, wrong mismatch screen.
  While a booking is focused there is nothing left to default: the server has
  already answered from `Booking.lodgeId`. The deferral lifts when a deliberate
  lodge change clears the focus.
- **The board-level `LODGE_MISMATCH` backstop, and why this route diverges from
  ignoring a contradiction** (#2701). `requested-room/options` and the
  hut-leader bed picker IGNORE a `lodgeId` that contradicts their named row.
  This route refuses it with a 409 carrying `code: "LODGE_MISMATCH"` — the same
  spelling as the writer's own refusal in `bed-allocation-move.ts`, which is
  untouched and remains the thing that actually protects the data. The board is
  different in one way that matters: it renders the focused booking and a lodge
  selector side by side, so quietly serving lodge A's board for a lodge-B
  booking under a selector reading "Lodge A" is an internally contradictory
  screen rather than a redundant parameter. The refusal is affordable **because**
  the selection fixes above mean the client cannot produce the pair — it sends
  the booking's own lodge, or sends no lodge and adopts the echo. An
  unresolvable `bookingId` still refuses nothing: the caller's own scope
  applies, because a stale deep link must not turn a valid board load into an
  error. The predicate lives in `src/lib/bed-allocation-board-scope.ts`, a
  client-safe module, so `bed-allocation-board-lodge-scope.test.tsx` can drive a
  fake server through the SAME function the route calls — which is what makes
  "the 409 cannot fire on normal navigation" a proof rather than a restatement,
  and is how the deactivated-lodge case was found.
  The board also offers a way OUT of the refusal — a control that drops the
  link's lodge and lets the server scope from the booking — because a hand-made
  URL should not be a dead end, and that is the only recovery that can succeed.
- **Stateful booking responses and queue positions keep their lodge owner**
  (#2701/#2887). The admin booking wizard owns each availability response by
  request and lodge, so a late Lodge A response cannot advance or resize a Lodge
  B booking. A waitlist position belongs to the entry's own lodge: the
  confirmation email reads it under the selected lodge's capacity lock, and
  every screen reads it from that lodge's live queue through
  `getWaitlistPositions` (#5402, `INV-CAP-041`); entries at other lodges count
  only as `MERGED` opt-ins that named this lodge. Only active lodges can
  receive offers, including as alternates. Entries at an inactive lodge keep
  their join time without a displayed position. They still count and may
  get offers at open lodges they named, unless emails are off or the entry has
  a promo code. Offer checks and waiting-page reasons use each active target's
  rules. An officer's minimum-stay exception stays at the original lodge.
- **Booking admission and lodge deactivation share one lodge lock** (#2701).
  Draft, confirmed and waitlist creation take the selected lodge's immutable
  capacity key before re-reading active status, member access and requested-room
  ownership. Deactivation takes config-import then the same capacity key and
  re-reads both the target and the “another active lodge remains” predicate.
  This prevents admission at a lodge that became inactive while the request was
  waiting and prevents concurrent last-two-lodge deactivations from leaving no
  active lodge.
- **The hut-leader bed picker obeys the same rule when an assignment is named**
  (#2678). `GET /api/admin/hut-leaders/available-beds` took `assignmentId` and
  `lodgeId` as unrelated parameters and never reconciled them, so a request
  naming assignment A at lodge B was answerable and returned lodge B's beds.
  `HutLeaderAssignment.lodgeId` is NOT NULL, so a named assignment already fixes
  the lodge: it is now derived server-side and a contradicting `lodgeId` is
  **ignored**, matching `requested-room/options` and the board above. The
  CREATE form is untouched — it has no `assignmentId`, so the lodge the admin
  chooses is the lodge it uses — and the writer's own cross-lodge refusal
  (`custodian-assignment.ts`, `BED_WRONG_LODGE`) stays as defence in depth. A
  derived lodge is still validated as active, which is identical to what the
  honest caller already got, because the row-edit form was already sending that
  same lodge. Pinned by
  `src/app/api/admin/hut-leaders/available-beds/__tests__/assignment-lodge-scope.test.ts`.
  Nothing here was exploitable: the reason it was safe was a guard on the write
  rather than the read being correct, which is the shape #2664 was filed about.
- **The hut-leader admin workspace is one selected lodge end to end** (#2887).
  Its assignment list, uncovered-night calculation, occupancy overlay and
  eligible-member search all require the same validated `lodgeId`; the create
  route refuses an omitted or inactive lodge before member lookup. The domain
  helpers make widening explicit: interactive coverage uses `{ kind: "lodge" }`,
  while the two genuine club dashboards must spell `{ kind: "all" }`. Lodge A
  responses are fenced after a switch to Lodge B and lodge-keyed in-memory
  overlays are cleared, so old assignments or red nights never inherit the new
  selector label. Two-lodge route/domain tests pin all four read filters and the
  create refusal. Coverage and eligibility use each guest's explicit `nights`
  rows when present, falling back to the legacy contiguous envelope only when
  none exist; a sparse stay on the 10th and 12th neither occupies nor suggests
  the 11th. Club-wide uncovered-night aggregation retains lodge identity, so an
  assignment at Lodge A does not suppress the same date at Lodge B.
  **An uncovered night is one row PER LODGE** (#2917): `getUnassignedHutLeaderDates`
  returns `{ date, lodgeId, lodgeName, lodgeActive, bookingCount, guestCount }`
  ordered by
  date then lodge name then id, so a night on which two lodges both lack a
  leader is two rows with each lodge's own counts, and every club-wide consumer
  — the dashboard attention card, the officer card, the sidebar badge and the
  stuck-state tile — counts lodge-nights and can name the lodge. The per-lodge
  trigger is a guest **active on that night** (`isGuestActiveOnNight`), which is
  deliberately not the auto-assign cron's operational-day, consent-filtered
  predicate: a departure-morning guest is not a night here, and a consent-pending
  member guest raises a row here that the cron will not auto-assign for. A
  `{ kind: "all" }` read is **not** filtered to active lodges: deactivating a
  lodge that still has future bookings is permitted with `force` and does not
  cancel them, so those guest nights stay visible with `lodgeActive: false` and
  are labelled as archived rather than disappearing from every surface at once.
  A single-lodge club's dates, counts and wording are unchanged; the lodge name
  and the lodge-night noun appear once the club has **more than one active
  lodge** — `countActiveLodges`, per the Presentation Rule below, never inferred
  from how many lodges a result happens to span — or once a row belongs to an
  archived lodge. Assignment
  creation serializes on the lodge key and repeats member, overlap and optional
  bed checks after acquiring it; overlapping same-lodge role-only/different-bed
  requests cannot both commit, while different lodges remain independent.

## Club-Wide Models (No Lodge Dimension)

These intentionally stay club-wide. Do not add `lodgeId` to them without a
new ADR:

- Membership: `Member`, `MemberAccessRole`, `MembershipType`, family
  groups, applications, subscriptions, lifecycle requests.
- Payments: `Payment`, `PaymentTransaction`, `PaymentRefund`,
  `CardRefundDashboardAnswer`, Stripe references. Payments attach to bookings;
  the booking carries the lodge. A dashboard-refund answer is a row of its
  payment, so it stays club-wide with that payment.
  `UnrecognisedStripePayment` (#4532) is a payment taken on the club's Stripe
  account outside the app, so it has no booking and therefore no lodge. Since
  #4624 it also records an app booking payment nothing settles; it then names
  the intent's `bookingId` as plain text with no relation (the booking may not
  exist here), and is still club-wide Finance evidence with no lodge.
  `StripeDispute` (#4911) is a cardholder's dispute of a club charge; it names
  the payment and booking it matched as plain ids with no relation, and stays
  club-wide Finance evidence with no lodge.
- Xero and finance: all `Xero*` models (including `XeroConnection`, the one
  operational connection row, #3806), `FinanceSnapshot`,
  `FinanceReportCategory*`, item/account mappings. One club-wide ledger and
  one operational Xero connection, consistent with
  `finance-dashboard/decisions/ADR-005-single-operational-xero-connection.md`.
- Email, notifications, audit log, webhooks, cron state, page content,
  media, committee, module settings (`ClubModuleSettings` stays one row).
  `OwedNotice` (#5433) is a notice a committed change still owes; it names
  its subject (a booking today) as a plain id with no relation, and the
  subject carries the lodge, so the marker has none.
  `MemberNotification` (#5467, `INV-CAP-048`) is an entry in a member's in-app
  notification feed; it names its booking the same way, and the booking carries
  the lodge, and the lodge offered, so the entry has neither.
- Inductions (`InductionChecklistTemplate`/`MemberInduction*`, all kinds
  including `HUT_LEADER`): inductions certify the member, not a building
  (recorded 2026-07-03). If hut-leader inductions ever diverge per lodge,
  that is a new ADR.
- `GroupDiscountSetting` and `BookingDefaults.nonMemberHoldDays` /
  `waitlistCrossLodgeOrder`: booking policy knobs that are club fairness
  decisions, edited club-wide on the booking-policies page.
- Skifield conditions (`WhakapapaReportCache`, the `skifieldConditions` and
  `skifieldWhakapapa` modules): public-website content, not lodge UI. A per-lodge/per-field
  conditions widget would be a future enhancement, not a scoping change.
- Maintenance-report policy and questions (`MaintenanceReportSettings`
  singleton, `MaintenanceReportQuestion`): the club asks the same bounded
  question set at every lodge, and the photo/retention/anonymous-QR policy is a
  club decision (#2780). The reports and their per-lodge QR signs above are
  lodge-scoped; the questions asked and the policy governing them are not.
- Food-order settings (`FoodOrderSettings` singleton, fork triyder/AlpineClubBookingsNZ#121): one food
  officer email and one officer label for the club. The orders above are
  lodge-scoped; who buys the food and what the club calls them is a club
  decision. A per-lodge officer would be a new setting, not a widening of this
  row.
- AI spend settings (`AiAssistantSettings`, `DiagnosticsSettings`, and the
  `AiSpendCurrencySettings` conversion-rate singleton added by #3354): each is
  one `id = "default"` row. The two AI modules are club-wide paid products with
  one credential and one monthly cap apiece, and the rate that turns the NZD
  provider price table into the club's configured currency is a property of
  the deployment (one club currency), not of a building. A per-lodge rate
  would have nothing to mean, because no lodge is billed for AI separately.
- Member message board (`ClubPost`, `ClubPostImage`, `ClubPostReport`, the
  `commsPortal` module): a post carries no `lodgeId`, decided as D-C1 on epic
  #2992 and delivered by #2993. Two reasons, and the first is the binding one.
  A post can be **shared onto the central-server network**, whose registry is a
  list of other CLUBS and which has no concept of this club's buildings — so a
  lodge on the row would have nowhere to travel to and nothing to mean at the
  far end. That is the same reasoning already recorded above for
  `ServerNzSettings`. Second, the board is club conversation rather than
  building operation: `Notice` next to it is club-wide on the same footing,
  while `MaintenanceReport` is lodge-scoped precisely because a physical fault
  belongs to one building. If a club ever wants a per-lodge board — a
  Whakapapa-only noticeboard — that is a new ADR and not a widening of this
  model, because the shared half would still have nowhere to put the lodge.
- Organisations (`Organisation`, `OrganisationContact`, the `OrganisationKind`
  and `OrganisationContactRole` enums): a school — and any later kind of
  organisation — is a **counterparty of the club**, not one of its buildings.
  The same school books Whakapapa one winter and a second lodge the next, and
  the record that has to survive that is its identity and its Xero customer
  link, neither of which a lodge qualifies. The stay's lodge already lives on
  the `Booking` and the `BookingRequest` that point at the organisation, so a
  `lodgeId` here would be a second, staler copy of an answer those rows already
  carry — the duplication `Booking.lodgeId` exists to avoid rather than to
  spread. `OrganisationContact` joins a person to an organisation as its
  teacher or contact and follows its parent, exactly as `MemberLodgeAccess`
  joins a person to a lodge and `Member` itself stays club-wide. Recorded for
  stage 1 of programme #2912 (issue #3366) **before** the schema changed, per
  the routing table in `AGENTS.md`. A per-lodge organisation — a school
  registered at one building only — would be a new ADR, and would still not put
  a lodge on this row: it would be a restriction junction in the shape of
  `PromoCodeLodge` above.
- Other lodges (`OtherLodge`, and `Amenity`, which hangs off it by
  `otherLodgeId` with cascade delete, added by triyder/AlpineClubBookingsNZ#50): the registry of **other
  clubs'** lodges — the names the public booking-request form offers under "Are
  you a member of another lodge?", the counterpart a booking officer picks when
  charging a visiting club's members, and the entries the Alpine Central Server
  exchanges between clubs. A row is another club's building, not one of this
  club's, so it has no `lodgeId` and nothing here is lodge-scoped: `Booking`
  and `BookingRequest` point AT an `OtherLodge` (restrict FK) and carry their own
  lodge. The same reasoning as `ServerNzSettings` above applies to the sync: the
  central server exchanges clubs' lodges with no dimension for THIS club's
  buildings, so a lodge dimension on these rows would have nowhere to travel;
  the one link between the two, `Lodge.centralLodgeId` (which of the central
  server's lodges a club lodge is, for the free-beds answer), sits on `Lodge`. An amenity is a fact about the
  other club's lodge and follows its parent; it is replaced as a whole set, not
  edited per row, so it carries no scoping of its own.

## Known Not-Yet-Scoped Surfaces (open)

Audited 2026-07-03; these are lodge-relevant but still club-wide or
default-lodge-pinned. Each needs an owner decision before work starts —
record the outcome here when decided:

(none — the 2026-07-03 audit list is fully resolved; see below)

## Resolved 2026-07-03 (delivered on `feature/multi-lodge-support`)

- **`BookingRequest.lodgeId` (nullable).** Null = the club's default lodge
  (all pre-migration rows); readers resolve `request.lodgeId ?? default`.
  The public general and school forms offer a required lodge choice when
  a second active lodge exists (the public settings endpoint exposes
  active lodges as id/name only); indicative pricing, capacity guards,
  holds, quote acceptance, approval, and the created booking all follow
  the request's lodge, and request emails carry that lodge's identity.
- **`BookingRequestSettings` stays club-wide.** Its three fields (pricing
  visibility, quote TTL, reminder lead) are booking-policy knobs like
  `BookingDefaults`, not per-property values; recorded club-wide rather
  than converted. A new ADR is needed to change this.

- **`WorkPartyEvent.lodgeId` (nullable).** Null = club-wide event (the
  pre-migration meaning). A lodge-bound event's internal promo resolves
  only for bookings at that lodge; the booking form filters events by the
  chosen lodge and labels lodge-bound ones.
- **`CalendarEvent.workPartyEventId` (nullable, #5148) stays club-wide.**
  It links a calendar entry to the work party that manages it; the calendar
  itself is club-wide, so the entry carries no lodge of its own and shows the
  work party's lodge name as its location. The work party's `lodgeId` stays
  the one lodge fact. The member work party page and dashboard card list
  lodge-bound and club-wide work parties alike, naming the lodge; "Join Work
  Party" preselects the work party's lodge (or leaves the member's choice for
  a club-wide one).
- **`LodgeSettings` / `BedAllocationSettings` per-lodge rows.** A lodge's
  row is keyed by its lodge id (`id = lodgeId`); the legacy "default" row
  keeps serving the lodge it was soft-linked to in the phase-2 backfill
  (and single-lodge clubs). Resolution is own row → legacy row when unlinked
  or linked to the same lodge → code defaults; a legacy row linked elsewhere
  is never inherited, so one lodge's values cannot leak to another.
  `LodgeSettings` retains its existing first-write compatibility behavior and
  `hutLeaderLookaheadDays` remains a club-wide knob on its legacy row. A config
  import that carries a lodge's `capacity` (#3407) writes the lodge's own row,
  or the legacy row only when that row is already linked to this lodge; it
  never claims an unlinked legacy row, because that row serves every lodge
  without an own row. A new own row carries across everything an unlinked
  legacy row was serving the lodge — capacity, soft cap and the school
  hut-leader ticks (#3819) — and so does every other path that creates or
  claims a lodge's row: the school hut-leader save, and an admin capacity edit
  that claims an unlinked legacy row, which first gives each other lodge it
  served its own row with those values.
  `BedAllocationSettings` reads the same compatibility chain, but its admin
  API always requires one active lodge: a write updates `default` only when no
  lodge-id row exists and that legacy row is already linked to this lodge;
  otherwise it creates/updates the lodge-id row and leaves the legacy fallback
  untouched. Its
  `autoAllocationEnabled` and strict ordered `allocationPriorityOrder` apply to
  that lodge's board and booking lifecycle only; `[]` is a valid explicit
  neutral order. Config transfer writes authoritative per-lodge settings by
  lodge slug and keeps the legacy singleton path for older bundles. These
  settings soft-links keep a nullable `lodgeId` by design (the `NOT NULL`
  tightening applies only to the six entity tables; see
  `contract-release.md`).
- **CMS `{{lodge-capacity}}` token.** Gains an optional slug parameter
  (`{{lodge-capacity:lodge-slug}}`) for per-lodge figures; the bare token
  keeps resolving the default lodge. No cross-lodge total token — the
  capacity summing ban above applies to content tokens too.
- **Kiosk lodge identity.** The kiosk access payload includes the
  operating lodge's name (null for single-lodge clubs, ADR-002) and the
  kiosk header displays it.
- **Per-lodge kiosk accounts (admin surface).** The Lodge Kiosk admin
  page lists every LODGE-role account with its bound lodge, creates
  additional kiosk accounts bound via a STAFF grant in one step, and
  rebinds/unbinds (unbound = default lodge). The binding mechanism is
  `getStaffLodgeBinding`, which returns `none` (unbound → default lodge),
  `bound` (one grant → that lodge), or `ambiguous` (two or more grants).
  An `ambiguous` binding is **denied, never defaulted**: `resolveKioskLodgeId`
  throws `AmbiguousKioskLodgeError`, which every kiosk data route maps to a
  `403` (via `kioskLodgeAuthErrorResponse`, so a one-click misconfiguration
  is a clean deny rather than a 500) and PIN login returns `403` directly
  ("assigned to multiple lodges — an admin must fix the assignment"), so an
  accidental double-grant cannot silently serve the default lodge's guest
  list/roster or accept its hut-leader PINs on a shared screen. Lodge controls render
  only with a second active lodge (ADR-002).

## School-Group Soft Cap

The school-group soft cap (the bed count above which a school group is
warned it needs a club member to host — a warning only; the hard limit
is the lodge's capacity) is per-lodge on `LodgeSettings.schoolGroupSoftCap`,
resolving via the default lodge in a single-lodge club (ADR-002) and
falling back to the code default (`DEFAULT_SCHOOL_GROUP_SOFT_CAP`) when
unset. It is editable on the lodge-settings card (both `/admin/setup`
and, per-lodge, the lodge hub).

"Who can be hut leader for school bookings" (#3819) is per-lodge on the same
row, as four booleans (`LodgeSettings.schoolHutLeader*`), resolved the same way
(`loadSchoolHutLeaderKinds`: own row, else the legacy row when unlinked or
linked to this lodge, else the code defaults) and edited only on the lodge hub.
Its writer (`saveSchoolHutLeaderKinds`) follows the config importer's rule:
it never claims an unlinked legacy row, and when one was serving the lodge the
new own row carries its capacity and soft cap. The approval writer and the
coverage helper read it for the booking's concrete lodge. The public school form measures against
the selected lodge's cap (the booking-request settings endpoint returns
each lodge's cap plus a top-level default for the single-lodge case).

## Capacity Configuration

Each lodge's capacity resolves in this order (`getLodgeCapacityStatus`):
active configured beds when the Bed Allocation module is on (capped by the
lodge's own capacity when that is lower), else the per-lodge
`LodgeSettings.capacity`, else 0 for every lodge, default included —
`club.json` is not a runtime fallback since #1982, so an unconfigured lodge
can never be overbooked. A lodge is created with its own `LodgeSettings`
row carrying the capacity Add lodge asked for (#3407). The per-lodge override is editable in core lodge config on
the lodge hub (`/admin/lodges/[id]`) regardless of the Bed Allocation
module, and on `/admin/setup`. Public and admin booking surfaces cap
guests against the _selected_ lodge's capacity (the public booking-request
settings endpoint returns each active lodge's capacity), and the server
re-validates per lodge.

## Service Rules

- Capacity is per lodge: "beds available on date D at lodge L". No code
  path may sum beds across lodges into one number.
- **`lodgeId` is `NOT NULL` on the six entity tables** (LodgeRoom, Locker,
  Season, Booking, ChoreTemplate, HutLeaderAssignment), enforced without an
  outage via a `default_lodge_id()` column default (migration `20260708001100`):
  an old colour's omitted-column insert auto-fills the default lodge, so no null
  is written mid-cutover. `lodgeNullTolerantScope` is now a strict `{ lodgeId }`.
  Policy/settings tables keep a nullable `lodgeId` (null = club-wide default) and
  scope via `resolvePolicyRowsForLodge`. See `contract-release.md`.
- **The club default lodge is the `Lodge.isDefault`-flagged row**, not the
  earliest-`createdAt` one (#1656 / #1627 option b, migration
  `20260709120000`). `getDefaultLodgeId()` and the `default_lodge_id()` SQL
  function both resolve `isDefault` first (then oldest active, then oldest of
  any state, as a defensive fallback), and the two sides are a mirror contract —
  changing one requires a paired migration for the other. The old
  `createdAt`-ordering resolution inverted on non-UTC databases when a lodge was
  created inside the seed's TZ-skew window; the flag removes that class. A slug
  pin was rejected because both the seed and the admin rename route regenerate a
  lodge's slug from its name, so no slug stays stable. Exactly one lodge is
  default, enforced by a partial unique index (`Lodge_isDefault_key`,
  `WHERE "isDefault"`). The migration backfills the flag onto the current
  default; there is no admin UI yet, so **to change the default, unset the
  current row and set the new one in a single transaction** (the partial unique
  index rejects a transient two-default state). Reassign the default before
  deactivating a lodge — a flagged-but-inactive lodge deliberately stays the
  default.
  - **Retired third resolver (#1656 review note, resolved by #1982):**
    `isDefaultLodge()` in `src/lib/lodge-capacity.ts` used to gate the
    club-config capacity fallback with its own oldest-active logic. #1982 removed
    that runtime fallback (capacity is now DB-only), so the resolver — and the
    divergence risk it carried — is gone. Any remaining default-lodge resolution
    routes through `getDefaultLodgeId()` (the flag-aware resolver).
  - **Documented exception — reporting occupancy denominator.** The admin
    reports occupancy view and the finance booking-metrics occupancy summary
    may sum the capacity of all active lodges to form the "all lodges"
    denominator (`resolveMetricsCapacityAndScope` in
    `src/lib/finance-booking-metrics.ts`, reused by `/api/admin/reports`).
    This is the only sanctioned cross-lodge capacity aggregate: a reporting
    read that never feeds availability, booking, or capacity-enforcement
    logic. The surface labels the figure as covering all lodges and offers a
    per-lodge selector; selecting a lodge scopes both the bookings and the
    denominator to that lodge.
- A booking's guests, nights, bed allocations, and requested room must all
  belong to `booking.lodgeId`. Enforce in service logic; add DB constraints
  where practical. Manual bed allocation rejects a bed whose room belongs
  to a different lodge than the booking, and the bed-allocation board,
  auto-allocator, and range approval all operate within one lodge scope.
- Pricing lookups (`findRateForNight`, `calculateBookingPrice`) operate on
  the seasons of exactly one lodge. Callers pass lodge-filtered season
  data; the pure calculation functions stay lodge-agnostic.
- The booking-creation capacity check locks per lodge, not club-wide.
  Two bookings at different lodges must not contend.
- Roster/chore generation for a date runs per lodge and only sees that
  lodge's templates and staying guests.
- Uniqueness-style date checks are per lodge: season overlap validation
  and the hut-leader assignment overlap check compare only rows of the
  same lodge (each lodge runs its own season windows and its own hut
  leader). Rows still missing a lodgeId during the expand release
  conservatively conflict at every lodge.
- Money stays in integer cents and booking dates stay NZ date-only,
  unchanged by lodge scoping.

## Admin Lodge List Access And Payload

`GET /api/admin/lodges` is the vocabulary every admin screen draws on to say
WHICH lodge it means, so its gate is a scoping decision and belongs here.
Delivered by #2925 (owner decision, 17 Aug 2026); the route's own docblock
carries the implementation reasoning and is not repeated.

**Access.** Any admitted administrator, expressed as the explicit option
`permission: "any-admin"` — the guard's own "holds view or better on at least one
of the seven areas" rule (`hasAdminPortalAccess`). It must stay EXPLICIT. A bare
`requireAdmin()` does not mean "any admin": `inferAdminAccessRequirement` reads
the `x-pathname` and `x-request-method` headers `proxy.ts` stamps on this route
and resolves them through `getAdminRouteRequirement`, which maps
`/api/admin/lodges` to `area: "lodge"` — so the old requirement returns by
inference and nothing changes. That is exactly what happened on PR #2885, whose
tests passed anyway because the shared `requireAdmin` mock fell back to
`hasAdminPortalAccess` when given no options, a semantic the real guard has never
had. The gate is therefore proved in `admin-lodges-access-gate.test.ts`, which
mocks neither the guard nor the headers, and again across the whole route tree in
`admin-route-authorization-proof.test.ts`, where this route is one of the three
non-finance addresses a finance-only grid is allowed to reach.

The presets this changed, all of which held `overview: "view"` and no `lodge`
entry: **`ADMIN_MEMBERSHIP`**, **`FINANCE_ADMIN`** and **`ADMIN_CONTENT`** — and,
since #2984, **`FINANCE_USER`** ("Finance Viewer"), which had no portal standing
at all when #2925 shipped and so was still refused. No preset was edited — adding
`lodge:view` to them would have widened eighteen other read endpoints on upgrade.

**Who still gets a 403**, which #2984 narrowed: a caller who is not an admitted
administrator. That is now the whole of the answer. A club-edited or custom role
holding `overview: "none"` used to be refused as well, and is not any more —
portal standing is any one of the seven areas, so a single-area grid of any kind
reaches this route and receives the narrowed payload below. `useLodgeOptions`
keeps its `forbidden` state for the callers who remain: a plain member, and a
role whose grid is empty.

**Payload, decided from nothing rather than trimmed from `lodgeSelect`.** A
caller WITH `lodge:view` keeps the whole record. A caller without it receives
`id`, `name`, `slug`, `active` and nothing else:

| Field | Out? | Why |
| --- | --- | --- |
| `id` | yes | the value every lodge-scoped request sends back |
| `name` | yes | the label in every selector, badge and heading |
| `slug` | yes | URL identifier, derived from `name`, so it discloses nothing more |
| `active` | yes | load-bearing: consumers filter on `active !== false`, and without it a deactivated lodge is offered as an option |
| `doorCode` | **no** | a physical-access secret, already kept out of audit metadata by `redactLodgeForAudit` |
| `address` | **no** | the lodge's physical location |
| `travelNote` | **no** | arrival instructions; its only vocabulary consumer is the MEMBER wizard, which reads `/api/lodges` |
| `createdAt`, `updatedAt` | **no** | record metadata no vocabulary consumer reads |
| `isDefault`, `displayConfig`, `displayNotice`, `displayNameGranularity`, `showGuestPhonesOnScreens` | **no** | never in either payload; listed so the enumeration is complete |

The narrowing is what makes the relaxation safe, so the two move together: a
future column is excluded by default because `lodgeIdentitySelect` names what
goes out rather than what stays in, and `serializeLodgeIdentity` names the same
four again so a planted select cannot leak through it either.

**Reading it: key on the absent FIELDS, never on a 403.** A narrowed payload is
a permissions answer wearing a 200, so a surface that needs the detail fields has
to notice they are missing. `lodge-details-panel.tsx` does, and renders its
explanation rather than a form whose address, travel note and door code are
silently blank. It tests `"doorCode" in row`, not `row.doorCode != null` — a
lodge with no door code SET sends `doorCode: null`, which is an ordinary editable
value.

**Writing it: the door-code wipe cannot happen, and the reason is the level
ranks, not a page gate.** The worry is real in shape: `PATCH
/api/admin/lodges/[id]` reads an absent key as "leave unchanged" and a `null` as
"clear it", so an editor seeded from a narrowed record and then saved would blank
a door code nobody was shown. But the PATCH requires `lodge:edit`, this route
narrows below `lodge:view`, and `edit` outranks `view` — so **every caller who
can write has already been served the full record.** The wipe is closed at the
server for every editor, present and future, without any of them cooperating.

The Lodges list editor additionally omits detail fields it was never given from
its PATCH body. That is belt-and-braces over the argument above, kept because it
is cheap and directly tested. It was deliberately NOT replicated in the lodge
setup wizard: a second copy bought no reachable safety, pushed a 913-line file
past its size ceiling, and made the wizard reject any incomplete test fixture —
it broke a passing back-link test on a lodge row that simply had not bothered to
include `doorCode`.

Booking fresh email copies (`booking-fresh-email-copy.ts`, ALP-588) use the
selected booking's persisted `lodgeId` for confirmations and pre-arrival
reminders. The shared reminder projection carries that same lodge to the
sender. Split payment links delegate to `issueSplitGuestPaymentLink`, which
uses each split child's lodge and existing per-lodge mint lock. These actions
never accept a lodge from the caller.

## Presentation Rule

When exactly one active lodge exists, member and admin UI must not show
lodge selectors, lodge columns, or lodge names in flows where they would
be redundant (ADR-002). APIs still require and return `lodgeId`; the rule
is presentation-only.

The exception is the screens where a member checks or pays for one booking.
The booking wizard (`INV-CAP-034`) and, for an existing booking, the booking
page, the arrival card and the public payment link (`INV-CAP-039`) always
name the booking's own lodge, in a one-lodge club too: a screen that looks
the same whether or not the lodge is right cannot warn anyone. Member
booking lists still follow this rule, with the lodge named on any row at an
archived lodge.

Lodge management is core and always available (ADR-005 removed the former
`multiLodge` Admin Module flag; the lodge routes are ungated). Runtime
booking, capacity, and pricing logic never branch on any lodge flag —
lodge count and `lodgeId` are the only lodge signals service code reads.

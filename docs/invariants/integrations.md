# Integrations

Audience: Developer, Agent.

Prefix defined in this file: **`INV-INT`** — webhooks and cron idempotency,
provider callback verification, what may appear in logs and webhook records, and
Xero member contact-group grouping.

Read this file when you are changing a webhook, a cron job, a provider callback,
what is logged about an integration, or Xero contact-group grouping.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) — every `INV-*` ID
with a one-line description of what it covers. ID scheme and allocation rules:
[`SCHEME.md`](SCHEME.md).

`INV-XERO` is deliberately not a prefix: the `INV-` namespace already carries
Xero invoice-number test fixtures, so the Xero grouping rules take `INV-INT`
alongside the rest of Integrations. See §1.2.1 of the scheme.

Every heading below whose whole text is an `INV-*` ID defines that invariant. IDs
are permanent: never renumbered, never reused. **The text under each ID is a
verbatim move from the source document and must not be reworded in place** —
only the ID heading lines were added.

## INV-INT-001

- Webhooks and cron jobs must be idempotent.

## INV-INT-002

- Provider callbacks must verify signatures, state, or expected origin before
  local mutation.

## INV-INT-003

- External provider calls should not be placed inside long database
  transactions unless there is a documented reason.
- A provider call held inside a lock has an explicit client deadline, zero
  in-lock retries, and a transaction timeout that fits both (#4919).

## INV-INT-004

- Email, Xero, and payment failures that affect business-critical outcomes must
  be visible and retryable.

## INV-INT-005

- Logs, webhook records, Sentry events, and PR comments must not expose secrets,
  OAuth codes/states, action tokens, client secrets, or personal data beyond the
  minimum needed for diagnosis.

## Xero member grouping (E8, #1934)

### INV-INT-006

- A single club-level mode governs member auto-grouping by membership type and
  age: `NONE`, `MEMBERSHIP_TYPE`, or `MEMBERSHIP_TYPE_AND_AGE`
  (`XeroGroupingSettings` singleton). Its rules live in one table,
  `XeroContactGroupRule` (`MANAGED` = the group the sync adds; `ACCEPTED` =
  tolerated, never removed). Subscription category is a second, independent
  axis with its own table (`INV-INT-050`).

### INV-INT-007

- The system NEVER creates, renames or deletes a Xero contact group. It only
  adds/removes a contact's *membership* of groups in the "managed universe" =
  groupIds referenced by ACTIVE rules that are applicable under the current
  mode, plus every group a subscription category is mapped to (`INV-INT-050`).
  Xero groups outside that universe are never touched.

### INV-INT-008

- Grouping is inactive when the mode is `NONE` and no subscription category
  is mapped (`isXeroGroupingActive`, the one predicate every short-circuit
  asks). Inactive grouping is a total no-op — the per-member sync
  short-circuits before any Xero call, the dry run has no diff, and the
  cancellation path performs no managed removals. `NONE` with a category
  mapped groups by category alone.

### INV-INT-009

- A rule targets a **set** of age tiers (`ageTiers`, #2093): the EMPTY set is
  the "all age tiers" wildcard (the migrated null "Any age"); a non-empty set
  matches a member whose tier is IN the set. Sets are stored canonical-sorted and
  a full-tier selection collapses to the empty set, so each shape has exactly one
  canonical form and the DB partial unique index dedupes reordered sets. In
  `MEMBERSHIP_TYPE` mode a non-empty tier set makes the rule inert.

### INV-INT-010

- Resolution is pure and mode-driven (`resolveMemberGrouping`): most-specific
  MANAGED match wins on the ladder `type + tiers` > `type-only` > `tiers-only`;
  among tiered rules **fewer tiers is more specific**, and an all-tiers (`[]`)
  rule is the LEAST specific in the tier dimension (a naive ascending
  tier-count comparator would wrongly invert this). Exact ties break
  deterministically by `sortOrder` then group id. ACCEPTED is the union
  of matching accepted rules plus the matched managed group. The effective
  membership type is resolved by the ONE shared policy helper
  (`resolveMembershipTypePolicyForMember`) at the CURRENT season year — pricing
  resolves per stay-night season, grouping resolves at "now"; the two must not
  be merged.

### INV-INT-011

- Add-suppression: the managed group is added only when the contact is in NONE
  of (matched MANAGED ∪ matched ACCEPTED), so members parked in an accepted
  group get no spurious add. A member matching no rule is left untouched (no
  removals); when such a member sits in managed-universe group(s) they surface
  as an information-only entry in the dry-run snapshot (never iterated by the
  bulk re-sync) for deliberate admin cleanup in Xero.

### INV-INT-012

- The cutover migration deactivates every pre-existing `XeroContactGroupRule`
  row it did not backfill itself, so only tier-only backfill rules are live at
  deploy; dormant legacy rules require a deliberate admin re-enable via the
  grouping UI.

### INV-INT-013

- Mode/rule changes NEVER auto-resync the population. Deactivating or deleting a
  rule shrinks the managed universe, so members already in that group are never
  removed by the system. Members re-group on their next trigger (age-tier
  change, current-season membership-type change, cron age-up) or via the
  explicit admin bulk re-sync.

### INV-INT-014

- The per-member sync keeps Xero calls outside DB transactions, ledgers each
  operation with an idempotency key (the per-add key carries a per-operation
  nonce so a legitimate later re-add is never swallowed by Xero's 24h
  idempotency window), adds before removing, and refreshes the contact cache
  from the post-write contact. A remove-404 is idempotent success recorded as
  already-absent — never counted as a removal; an add-404 is a ledgered
  failure.

### INV-INT-015

- The bulk re-sync is admin-triggered, dry-run-first, cache-pre-filtered to
  mismatched members, chunked and resumable by member-id cursor, and never
  advances the CONTACT delta-sync watermark. Members without a Xero contact are
  reported as skipped, never silently omitted.

### INV-INT-017

- **A Xero contact's `CompanyNumber` (NZBN) field carries the member's date of
  birth, in `dd/mm/yyyy`, and exactly one module encodes and decodes it**:
  `src/lib/xero-contact-date-of-birth.ts`. Four divergent copies of that parser
  had grown before #2859 — two of them local-midnight and wrong — so a new
  reader or writer imports this module rather than matching the pattern again.
  The stored value is a date-only `Date` at UTC midnight [INV-DATE-024], so the
  parse is `parseDateOnly` and the render is `formatDateOnly`, both UTC.
- **The sync is two-directional and neither direction erases the other.** The
  app SENDS a date of birth it holds, on contact create and on contact update.
  The Xero→app direction (`xero-inbound/contact.ts`, `xero-member-import.ts`)
  only ever FILLS A GAP — it writes a date of birth onto a member who has none —
  so the pair cannot loop.
- **Three things the outbound write must never do**, all enforced in
  `buildXeroContactCompanyNumberPatch`. That field is the NZBN, and an
  organisation or school account may carry a real business number in it, so
  every one of these is somebody else's data:
  1. **Never send `""`.** A member with no date of birth contributes no
     `companyNumber` key at all. Absence is expressed by omission, never by
     blanking.
  2. **Never overwrite a value the DECODER cannot read as a calendar day.** The
     test is `parseXeroContactDateOfBirth`, not a `dd/mm/yyyy` shape match. The
     two disagree — `12/34/5678`, `31/02/1990`, `00/00/0000`, `99/99/9999` and
     the US-ordered `06/15/1985` all match the pattern and are all refused by
     the decoder — and a value this app would not import is a value it must not
     overwrite. A shape test here was a live defect (#2867 review).
  3. **Never write when nothing is known about the field.** "Known" means an
     observed `XeroContactCache` row for that contact. No row means no
     observation, and no observation means no write — not "the field must be
     empty". The app links contacts it did not create: `findOrCreateXeroContact`
     resolves a member onto a PRE-EXISTING contact by email match and then by
     exact-name match, writing no cache row, so a contact holding a genuine NZBN
     presents to an update as "no row". A cache row that exists and holds `null`
     is the opposite — a positive observation that Xero's field is empty — and
     is writable. Nothing may manufacture that state: erasure DELETES the cache
     row rather than nulling the field, precisely so it cannot be read as an
     observation (`deletion-requests/[id]/route.ts`,
     `member-lifecycle-actions.ts`).
- **There is no backfill, and its absence is a decision rather than an
  oversight.** The outbound write fires only when a contact is created or
  updated, so members already on file populate the NZBN field the next time
  something on their record changes; the owner chose that over a bulk push
  (15 August 2026).
- Because the outbound payload now carries a date of birth, `companyNumber` is
  redacted out of anything stored or logged; see [INV-PRIV-011].

## Endpoint modes external consumers still call (#2678)

### INV-INT-016

**`GET /api/bookings/rooms` keeps its no-`lodgeId` mode because CONSUMERS
OUTSIDE THIS REPOSITORY still call it that way** — not because anything in
`src/` needs it (#2678 surface 4).

The unscoped signature is the **pre-multi-lodge** one. This repository is a
template that other clubs fork and run, and their booking wizards and external
integrations still call the endpoint without a `lodgeId`. Requiring one would
break them for no internal gain. Since #2677 no page in `src/` uses the mode, so
from inside this repository it looks like an oversight and a tidy-up will
propose deleting it. It is not: the reason cannot be re-derived from the code,
which is why it is written here rather than left in a closed issue.

Four things follow, and all four are load-bearing:

- **Do not make `lodgeId` required, and do not delete the branch.** Changing the
  mode is a breaking change to a published contract with no internal benefit.
  The eligibility filtering is what makes retaining it SAFE — a named forbidden
  lodge answers `403`, an unscoped listing is filtered to the member's eligible
  lodges — but it is not the reason for retaining it.
- **No client in `src/` may call it without a `lodgeId`.** Doing so is the
  #2664 defect (a picker offering another lodge's rooms for a booking whose
  lodge is already fixed), and internal reuse of the mode is what made that
  defect possible. Pinned by
  `src/app/api/bookings/__tests__/rooms-unscoped-mode-has-no-internal-caller.test.ts`.
- **The unscoped listing EXCLUDES ARCHIVED LODGES** (#2727). It filters on
  `Room.active`, on the member's booking restrictions, and on the LODGE's own
  `active` flag, in both eligibility shapes: a default-open member's club-wide
  listing, and a restricted member whose `BOOKING_RESTRICTION` rows name a lodge
  that was archived afterwards. This is part of what "retained" means, not a
  separate nicety — the mode is discovery ("where could I book?"), and a club
  archives a lodge when it is closed, sold, out of service or seasonally shut,
  so offering its rooms invites a member to try somewhere the club has
  deliberately withdrawn. Eligibility and service state are different questions
  and both must be asked. The named-lodge branch is deliberately NOT filtered
  this way: naming a lodge is not discovery, and the caller already holds the
  id. Pinned by
  `src/app/api/bookings/rooms/__tests__/rooms-route-lodge-scope.test.ts`, which
  covers both branches because nothing in `src/` walks the unscoped one.
- **Describing the mode counts as documenting it.** A comment in `src/` that
  discusses this endpoint and archived lodges must cite `#2727` or
  `INV-INT-016`. This exists because #2727's own review caught two comments
  still asserting, in the present tense, that the unscoped mode has no
  lodge-`active` filter — after the route and three docs copies had been
  corrected. A stale description of a leak reads as a live one, and no lint,
  typecheck or index gate looks at prose. Pinned by the third case in
  `src/app/api/bookings/__tests__/rooms-unscoped-mode-has-no-internal-caller.test.ts`.
- **This retention covers the DISCOVERY READ, and nothing else** (#2701). It is
  not a general licence for an omitted `lodgeId`, and specifically it does not
  extend to `POST /api/bookings`, which now REFUSES a create that names no
  lodge (`INV-CAP-034`) rather than resolving one. The two are consistent, and
  the distinction is the same one this entry already draws when it says the
  named-lodge branch is deliberately not filtered because "naming a lodge is not
  discovery": an unscoped READ answers a real question — *where could I book?* —
  whereas an unscoped CREATE answers none, because nobody books "somewhere".
  Retaining a published read mode for forks costs those forks nothing; filling a
  blank on a write cost a member a paid booking at a lodge they were never
  shown. Said here because a reader who arrives holding only this invariant will
  otherwise read it as blessing both.

History, because the rule reads as obvious once it is written down and was not:
until #2727 this listing filtered on `Room.active` and booking restrictions but
not on the lodge's `active` flag, so an unrestricted member's cross-lodge
listing included archived lodges' rooms
(`docs/multi-lodge/lodge-scoping-contract.md` recorded it as behaviour rather
than as a defect). Pinning the mode with a rule while it carried that leak meant
the rule protected the leak too, which is why #2727 amended this rule rather
than only patching the route. Removing rows from a published response is a
visible change for an external consumer, and it was taken as a compatibility
note rather than a breaking change on the ground that no consumer can
legitimately depend on being offered an out-of-service lodge.

### INV-INT-018

- **A Xero contact id has at most ONE local home.** Two unique columns can hold
  one (#3366) — `Member.xeroContactId`, `Organisation.xeroContactId` — with no
  constraint spanning tables. Both holding it makes a school and a person one
  customer.
- **Every writer refuses rather than guesses**, throwing
  `XeroContactTwoHomesError` naming the holder. `xero-contact-home.ts` holds the
  check, the lock and the transfer. **Every linker in the tree takes it, with no
  exception but `INV-INT-020`** — and that is MEASURED, not listed:
  `xero-contact-linker-census.test.ts` reads the tree from disk, finds every
  site that writes a non-null `xeroContactId` onto a `Member` or an
  `Organisation`, and fails when the set is not the declared one. A prose list
  is a memory of the population rather than the population; this one had already
  drifted, naming five paths while an entry below named a sixth. Clearing the
  column is not linking and is excluded: an unlink cannot give a contact a
  second home.
- **The refusal is SYMMETRIC**: the member resolve searches Xero by email and a
  school's contact carries its invented member's address, so a collision needs
  no race.
- **Serialised by `hashtext('xero-contact-home:<contactId>')`**, its own
  keyspace, taken after the writer's entity advisory key and BEFORE any `Member`
  row lock (`INV-LOCK-002`), because the transfer takes a member row while
  holding it. No provider call inside.
- **ONE exception, and only one: `INV-INT-020`** — a school takes the contact
  its own invented member holds. The refusal above then runs unweakened, so a
  transfer that declines to fire can only ever produce a refusal.
- **Bounded.** #3369 removes the invented member, the other home. Pinned by
  `organisation-reader-contract.test.ts`.

### INV-INT-019

- **A Xero link that cannot be made fails LOUDLY and stays REPLAYABLE.** The
  sync operation is recorded `FAILED`, never closed as skipped, and keeps its
  idempotency key so a replay converges on the same contact rather than minting
  a second. No invoice is ever raised against a customer nobody chose.
- **An Organisation-linked booking is invoiced as the Organisation or not at
  all** (owner, 13 Sep 2026, #3367). There is no fallback to the booking's
  member: the returning school's contact is taken rather than borrowed, so
  anything left for a fallback to catch is a genuine failure.
- **A stale contact reference is repaired against the INVOICED party**, not the
  booking's member: the member repair searches Xero by email, and a school's
  recorded address is routinely a teacher's own.
- **The organisation resolve never searches by email**, for the same reason. Its
  only adoption path is a name Xero itself refused to duplicate, and a contact
  adopted that way is re-shaped to the organisation form so a school stops
  reading as a surnameless person.
- **A correction that is only cosmetic never fails an invoice.** The
  contact-person refresh and the organisation-shape correction record `FAILED`
  and retry on the next resolve; neither throws into the invoice, because a
  contact that already works must not be held hostage to its own shape.
- **This rule exempts no linker, and a two-homes refusal is a TERMINAL SKIP
  rather than a retry (#2939).** The two once-exempted paths take the
  `INV-INT-018` key and refusal. The inbound reconciler then skips that
  participant; the bulk contact sync reports it under `skippedOther`, out of the
  cursor's retry list. A retry would be permanently red and burn quota, the
  remedy being in Xero rather than in the loop. Pinned by
  `xero-contact-linker-census.test.ts`,
  `xero-two-homes-refusal-callers.test.ts`,
  `phase4-contact-sync-and-import.test.ts`.

### INV-INT-020

- **A school's Xero contact changes hands exactly ONCE, and only to its
  Organisation** (owner, 13 Sep 2026, #3367). The single exception to
  `INV-INT-018`, which then runs unweakened immediately after it. Nothing moves
  at Xero: the contact keeps its id, its history and every invoice raised
  against it.
- **The holder is a returning school's own invented school member**, minted for
  an earlier booking. Its link and its `CONTACT` ledger rows are released in the
  same transaction that claims the id for the organisation, and the hand-over is
  audited (`xero.contact.moved_to_organisation`, `xero`).
- **Four legs, all read from the database under the contact-home lock**, never
  from a caller's argument: this school's history resolves to the member, no
  other school's positively does, it cannot sign in, it is not one of the
  school's named contact people. The first two read `Booking.organisationId` AND
  the `BookingRequest` that minted the member (`convertedMemberId`, with
  `organisationId` or a `schoolName`), because that column is written only from
  this release and a returning school's earlier booking carries none.
- **A proof may never be stricter than the match that produced it.** Names use
  the folding Xero's own contact-name search uses (`xero-contact-name-match.ts`,
  one home); stricter refuses the very contact the provider matched, and the
  school is then never invoiced at all.
- **Leg 2 refuses only on EVIDENCE**: another organisation id, or a name
  resolving to a different existing `Organisation`. An unresolvable name is
  ambiguity, not evidence, and must not out-vote history that positively
  resolves. Pinned by `organisation-reader-contract.test.ts`.

## Xero account mapping keys (#2717)

### INV-INT-021

- **A new Xero account mapping key ships with three things, always** (owner,
  10 Aug 2026, #2717): an account filter, a fallback for while unset, a setup
  prompt saying so. Never a hard failure on upgrade, never a silent default.
- **Filter on the account's CLASS, not its type** — Xero types four kinds of
  account as expenses; class means "an expense account".
  `normalizeXeroAccountClass` is the ONE reading of it, shared with the finance
  reports. A definition may narrow to types within a class or accept several
  (`hutFeeRefunds`, #5235).
- **Structural: a filter exists and the picker obeys it.**
  `accepts` is REQUIRED on every definition in
  `src/lib/xero-account-mapping-keys.ts`, the one registry the picker, API
  allowlist, resolver and seed derive from; `accountsForMappingKey` is a
  picker's only filter.
- **A code set or changed is checked against a fresh chart** (owner,
  22/28 Nov 2026, #5235): save and config transfer refuse one outside
  `accepts` or unlisted (`changedCodeRefusals`), fetching a stale chart (503
  if unreachable). Unchecked only while disconnected. `mappingWriteViolation` refuses what the registry
  sees: unknown key, account code on an item-only key, item code on a key
  reading none, blank code.
- **The fallback is ONE hop, and verbatim**: while unset,
  `getResolvedAccountMappingWithFallback` returns the fallback key's resolution
  unchanged, so an upgrading club posts where it did. A fallback key declares
  none itself.
- **"Configured" means the club CHOSE a code** — `isCodeExplicitlyConfigured`,
  asked of the code being shown, never a server flag that stales mid-edit.
- **The prompt is in TWO places**, the mapping row and the `xero-mappings` setup
  step: the mappings section starts collapsed.
- **`goodwillWriteOffs` is the first instance**: income or EXPENSE
  (`INV-CONFIG-010`), falling back to `hutFeeRefunds`. Only a noteless legacy
  `ADMIN_ADJUSTMENT` mint, or a Goodwill grant while unset, routes to it.
  Own money is a receipt now (`INV-PAY-174`). Pinned by
  `xero-account-mapping-registry.test.ts`,
  `goodwill-write-off-account.test.ts`.

## Bulk person-contact seeding (#2939)

### INV-INT-022

The read-only census; the run is `INV-INT-023`.

- **The dry run writes nothing** — no `Member` row, operation, outbox entry or
  audit — and REFUSES while the Xero contact cache has never been refreshed,
  because every member then looks like "no contact in Xero", the one answer that
  produces duplicates. It reports that cache's AGE and warns past a week:
  staleness is what turns "no cached match" into a duplicate.
- **Schools leave the population.** `Role.SCHOOL`, any member invented as a
  school's booking contact (both generations of the tie, as `INV-INT-020` reads
  them, and the request TYPE), anonymised accounts, a dependant who lost an
  inherited address, other `.invalid` addresses and whoever the shared create
  gate refuses are all excluded.
- **Ambiguity is handed back, never guessed, on BOTH matching axes.** A member
  goes to an operator when the contact on their address is a school's, another
  member's, one of several, or differently named; when a second unlinked member
  shares that address; or when Xero already holds an active contact under that
  member's exact NAME. The name axis is not optional: Xero enforces contact-name
  uniqueness, so a census reading addresses alone cannot see the collision the
  provider itself will raise. Pinned by
  `xero-missing-contact-seeding.test.ts`,
  `organisation-reader-contract.test.ts`.

### INV-INT-023

The bounded run; its census is `INV-INT-022`.

- **Bulk seeding RESOLVES NOTHING ITSELF.** Every contact comes from calling
  `findOrCreateXeroContact` once per member, so link-before-create, the
  member-scoped idempotency key, the `INV-INT-018` and `INV-CONFIG-005` refusals
  and email containment come from that funnel rather than second copies. It is
  therefore NOT the bulk path `INV-INT-019` once exempted: holding no
  transaction across contacts, it takes and releases the contact-home key once
  per member, as for a single invoice.
- **The funnel is asked AUTHORITATIVELY, or nothing is done for that member.**
  `requireAuthoritativeMatch` turns the funnel's two proceed-anyway fallbacks
  into refusals: a failed Xero search no longer falls through to a create, and a
  name-uniqueness rejection is no longer recovered by adopting the same-named
  contact on the NAME alone. Both defaults are right where a blocked invoice is
  the expensive outcome, and inverted here, where nothing is blocked and a wrong
  contact is permanent. A refused member is a recorded failure, left unchanged.
- **A run touches the INTERSECTION** of the reviewed ids with a pushable set
  recomputed server-side, AND refuses when the plan's digest has moved. The
  reviewed half excludes anybody eligible only since the review; the recomputed
  half revalidates every row; the digest covers what neither sees, a member who
  stays pushable while what would HAPPEN to them changes. The contact returned
  is compared against the one the plan named. Writes are idempotent by member.
- **Bounded and non-blocking.** The chunk size is DERIVED from a member's real
  call cost, which rises when contact grouping is on; a wall-clock budget
  returns a partial result rather than losing it to a route timeout. A failure
  is recorded and the chunk continues, the funnel having left that operation
  `FAILED` and replayable (`INV-INT-019`); a daily limit halts it. Pinned by
  `xero-missing-contact-seeding.test.ts`, `missing-contacts-panel.test.tsx`.

## Erased-member Xero contact review (#3058)

### INV-INT-024

No erasure path asks Xero to change, archive, blank or delete the member's
CONTACT; this review is how anybody finds out what an erasure left behind.

- **No Xero contact write, on any erasure path.** Neither erasure source names a
  provider call or an outbox enqueue; each reaches one Xero-named module, the
  contact-create fence; and `findOrCreateXeroContact` refuses an anonymised
  member before any provider call, so a credit note's contact repair cannot mint
  one either. Erasure never waits on Xero; no provider-cleanup state exists for
  a replay to create.
- **Erasure is not free of Xero writes, and the guard names which.** Cancelling
  the member's paid future bookings enqueues a credit note — the accounting
  ledger, not the contact. Every directly imported module reaching Xero is
  declared in the contract test.
- **A retired contact link is NOT an erasure.** Four other paths retire one, so
  the erasure is proved POSITIVELY from a durable decision record — never from
  the anonymisation markers (`INV-LIFE-015`), which a hard delete leaves no row
  to carry.
- **A contact anything local still points at was never orphaned.** Ownership
  goes through `INV-INT-018`'s one accessor, over both columns.
- **Ids only; `finance:view` to read, `finance:edit` to check.** A row carries a
  member id, a contact id, the erasure kind and its date. The contact cache is
  read for `contactId` and `contactStatus` alone; the live check keeps only the
  status and writes no `XeroContactCache` row.
- **A row is retired only by observing Xero, and otherwise stays.** The `POST` —
  `getContacts` over the listed ids, archived included — is the one thing that
  makes the list shrink; no document may say Contact Sync does. A contact left
  live in Xero stays listed indefinitely.

Rationale: [`xero/ARCHITECTURE.md`](../xero/ARCHITECTURE.md). Pinned by
`xero-erased-member-contact-review.test.ts`,
`xero-erased-member-contact-status-check.test.ts`,
`member-erasure-no-xero-mutation-contract.test.ts`,
`erased-member-contacts-panel.test.tsx`.

## Xero operations resolved in Xero (#3635)

### INV-INT-025

An outbound Xero operation an officer marked **resolved in Xero** is done: never
re-run, never offered for retry, never re-minted beside (owner decision,
28 Sep 2026) - but still reported.

- **One predicate.** `isResolvedInXero` (`xero-operation-resolution.ts`); a
  `where` clause spells it on `manuallyResolvedAt`. The mark leaves the row
  `FAILED`/`PARTIAL`, so status alone reads it live; a late success lands
  and alerts, except per `INV-INT-029`.
- **Retry and requeue answer 409;** the drain cancels that row.
- **Enqueues and the outbox respect it.** A resolved refund note covers its
  recorded amount, so later refunds still get notes, unless voided or deleted
  (#4250), a refund request's (#4265) or its retry's note counts (#4051); one
  sum (`sumRefundCreditNoteCoverageCents`) caps enqueue, send and gap. No
  booking invoice is queued while the latest create is resolved; only
  single-booking force-sync overrides it, audited. The outbox cancels, unsent, a copy queued before a
  sibling was resolved.
- **Resolve and retry.** The route refuses while the operation is RUNNING, a
  live copy is queued, or a queued retry is RUNNING or started before the mark
  and completed after it - checked after the mark is written, then withdrawn.
  Gaps: clock skew; a `retryXeroSyncOperation` caller bypassing the drain.
- **Applied-credit operations are retry-only.** The route refuses them; a
  pre-release mark on one is void on the retry path.
- **A FAILED booking or extra invoice** takes no bare mark (`INV-INT-058`).
- **Done is not absent.** `getBlockingOperation` returns `retryable`, `blocked`
  or `resolved`; a resolved row never outranks a live one, nor is dropped.
  `buildRetryAction` takes only `retryable`. The repair tool and booking page
  report `RESOLVED_IN_XERO_BY_OFFICER` where no document is recorded; the tool
  also for a hand-allocated note, the page where none is owed.

Pinned by `xero-operation-retry.test.ts`, `xero-operation-queue.test.ts`,
`xero-operation-routes.test.ts`, `xero-operations-panel-failed-default.test.tsx`,
`xero-operation-outbox.test.ts`,
`xero-booking-repair.test.ts`, `refunds-missing-credit-notes.test.ts`,
`booking-provider-mismatches.test.ts`.

### INV-INT-028

A payment refund credit-note create resolved by hand names the Xero note the
officer made: one note, one refund (#4421, owner decision 26 Oct 2026).

- **Asked of one population.** `refundNoteResolveShape`
  (`xero-resolve-refund-note.ts`) asks for the number on a FAILED row naming no
  note, among the rows `readResolvedRefundCreditNoteCoverage` reads that are
  their own refund's (`countsTowardRefundNoteCoverage`). A member credit's note
  asks too (ALP-1198, `xero-resolve-member-credit-note.ts`): its credit is
  stamped with it, under the owner's credit key. Every other row resolves as
  `INV-INT-025` says; a number sent for one is refused. Refused too: a PARTIAL
  row naming no note, an unreadable amount, and a row a retry or same-key run
  already raised.
- **Checked as the hand-made answer is.** `verifyHandMadeRefundNote`
  (`INV-ADDPAY-042`), before any transaction: approved or paid, a sales credit
  note for the booking's contact, the row's exact amount in the refund's
  currency.
- **Recorded once, and tracked.** Under `lock(1)`, then the Payment row: a
  retry since the read, a superseding run, a live copy, another create row or
  any link recording the note refuses with a 409, writing nothing; then the
  status-guarded claim writes the mark and the note, and the answer's own
  writer (`writeHandMadeRefundNoteLink`) its live link, so a void is caught and
  the note counted once. A
  withdrawn mark retires its link (audited; a failed withdrawal alerts); only
  that row takes it back. Refusals are audited.
- **Legacy.** Rows resolved before #4421 name none.
- **A create records once (#4426, #4656).** Under the Payment row,
  `recordCreatedRefundNote` claims its row, then refuses a note another create
  row records; a note kept out or not recorded in time is audited and
  alerted, never linked, settled or failed.

Pinned by `xero-resolve-refund-note.test.ts`,
`resolve-records-refund-note.realdb.test.ts`, `advisory-lock-guard.test.ts`,
`xero-late-refund-note-after-resolve.realdb.test.ts`,
`xero-refund-note-record-gaps.realdb.test.ts`.

### INV-INT-035

While Xero holds a payment refund note the app could not record, no other
refund note on that payment is sized or raised until that note is recorded
(#4688).

- **The mark is on the row.** A record that loses its wait (`INV-INT-028`,
  #4656) stamps its own create row `REFUND_NOTE_UNRECORDED`, naming the note
  in its response payload; row-only and guarded on its claim: RUNNING, or the
  FAILED row Mark failed left; never a resolved row or one naming a note.
- **One read fences.** `findUnrecordedRefundNoteOperation`: a stamped,
  unresolved row naming no note, whatever its status or age, unless a live
  or voided link on the payment now records its note. Every refund-note create
  waits on it before sizing, back to PENDING as
  `REFUND_NOTE_AWAITING_RESOLVE`, which the outbox scan and the retry drain
  space out (#4692); Retry, Requeue and Retry all refuse the payment's
  refund-note creates; the nightly self-heal queues none.
- **Resolving lifts it.** The resolve's claim sets `manuallyResolvedAt`; a
  withdrawn resolve restores the fence. A PENDING copy the fence holds does
  not refuse the resolve; once the fence reads lifted, a copy queued before
  the resolve closes CANCELLED (`INV-INT-025`). A stamped row whose note
  another row recorded resolves with that note, adding no link.
  Mark failed and Reset stale running keep the code and the note's message.
- **Limits.** Until the stamp lands the row holds others back only as a live
  claim (#3880). A stamp that fails is logged, and the alert says nothing
  holds later notes back.

Pinned by `xero-refund-note-in-flight.test.ts`,
`xero-late-refund-note-record.test.ts`, `xero-refund-note-crash-window.test.ts`,
`xero-operation-outbox.test.ts`, `xero-operation-queue.test.ts`,
`xero-resolve-refund-note.test.ts`, `xero-operation-routes.test.ts`,
`cron-credit-reconciliation.test.ts` and, against real PostgreSQL,
`xero-unrecorded-refund-note-fence.realdb.test.ts`.

## An account-credit note's member credit (#4685)

### INV-INT-036

An account-credit Xero note stamps the one member credit it was raised for, and
a note is on at most one of a booking's cancellation credits
(`MemberCredit.xeroCreditNoteId`, which `INV-PAY-023`'s allocation engine reads
as the lot's note).

- **The row names its credit.** Every enqueue of a payment's account-credit
  note adds `memberCreditId` to the queued payload: the cancel's credit branch,
  both inbound Internet Banking mint arms (a replay names the credit it found),
  and the repair tool's missing-note action when one credit makes up its sum.
  The executed payload keeps it, so a retry stamps the same credit. One reader,
  `readAccountCreditNoteCredit`, serves both parses.
- **The stamp writes that row by id** (`stampCancellationCreditXeroNote`),
  scoped to its member, booking, type and amount, and only while it names no
  note. It never overwrites a note, and a note already on one of the booking's
  cancellation credits stamps nothing more. Inbound reconciles stamp unheld
  notes through it, by the outbox row's credit (#4705).
- **Rows queued before the field** name no credit, so the stamp falls back to
  the old match (member, booking, amount, the three pipeline descriptions), one
  credit at a time, oldest first - never every equal credit at once.
- **No lock.** The write moves no balance, status or settlement money, and each
  is one null-guarded single-row update (`INV-LOCK-001`; no key or order,
  `INV-LOCK-002`; no new site, `INV-LOCK-003`).
- **Limits.** A payment gets one account-credit note (the enqueue keys it on
  the amount; no writer retires its link), so a second equal credit gets none,
  and no writer mints one today. Two writers stamping one note on two credits
  at once can both land.

Pinned by `xero-account-credit-note-stamp.test.ts`,
`xero-operation-outbox-payload.test.ts`, `xero-operation-outbox.test.ts`,
`xero-operation-retry.test.ts`, `booking-cancel.test.ts`,
`xero-inbound-reconciliation.test.ts`, `xero-booking-repair.test.ts` and,
against real PostgreSQL, `xero-account-credit-note-stamp.realdb.test.ts`.

## A manual credit grant's Xero note (#4431)

### INV-INT-037

An approved positive manual grant queues one `ADMIN_GRANT_CREDIT_NOTE` on that
credit. The worker stamps that row and no other, and a replay does not create a
second note.

- **Queued with the credit.** Approval writes the `MemberCredit` row and the
  outbox row in the same transaction. The note's Xero id does not exist yet, so
  approval does not call Xero. The account is the one the requester chose.
- **The stamp is that row.** One update, matching the credit's id, type and
  amount, and only while `xeroCreditNoteId` is null. The same note id is
  success. A different id fails and is not overwritten. The link role is
  `ADMIN_GRANT_CREDIT_NOTE`.
- **A contact repair keeps the queued request (#5221).** The repair's stored
  payload spreads `buildAdminGrantCreditNotePayload`, the builder approval
  queues with. The outbox routes the row by that `queueType`, and a Retry
  requeues in place only a row holding it (`INV-INT-041`).
- **No new lock.** The stamp moves no balance (`INV-LOCK-001`). It uses no new
  key or order (`INV-LOCK-002`) and no new site (`INV-LOCK-003`).

Pinned by `xero-admin-grant-credit-note.test.ts`, `member-credit.test.ts`,
`xero-operation-outbox-payload.test.ts` and
`xero-admin-grant-credit-note-contact-repair.realdb.test.ts`.

## Deducting credit that has a Xero note (#5241)

### INV-INT-045

An approved deduction of credit with a Xero credit note corrects that note;
the member's free credit on it then equals Xero's remaining credit to the
cent. It never raises a second credit note.

- **Reserved, then corrected.** Approval writes write-down rows stamped with the
  note (`reserveNotedCreditDeduction`) and queues one
  `ADMIN_CREDIT_DEDUCTION_CORRECTION`. Noteless credit goes first; one naming a
  duplicate takes no note (`INV-PAY-187`). A queued grant note refuses others.
- **Void or bill back, one line per note.** A note is voided only when it funds
  one lot, unused and taken whole. Otherwise an unemailed invoice for only
  the cents taken back, with the note's contact, account and tax basis, is
  allocated to it. One helper: `correctXeroCreditNote`
  (`xero-credit-note-correction.ts`).
- **Applied once.** Each write has its own `buildXeroIdempotencyKey`. A
  retry reads the note and finds the invoice by reference before writing. A
  note changed in Xero, or with mixed lines, fails without a write; several
  are read before the first write.
- **Cancel only untouched lines.** Cancel reads Xero for each uncompleted line: no
  live invoice with the reference, no void-line note voided. Under the lock it
  claims the operation as read, then the correction, and restores those lines.
  Completed lines and noteless cents stay: COMPLETED with `cancelledAt`. The fence
  (`providerMutationStartedAt`) refuses cancel; only a definite refusal lifts
  it. Never marked resolved.
- **Readers wait.** The outside-spend mirror, the converge and the flag skip a
  note while its correction is RESERVED (`admin-credit-deduction-note-guard.ts`).
  A note voided by a completed line raises no alert.
- **Lock.** Approval, worker and cancel take only the member credit-ledger key
  (`INV-LOCK-001`, `INV-LOCK-003`). The holder is re-read under it: after a merge
  the worker restarts on the new key; cancel refuses.

Pinned by `admin-credit-deduction-plan.test.ts`,
`admin-credit-deduction-reserve.test.ts`, `xero-credit-note-correction.test.ts`,
`admin-credit-deduction-lifecycle.test.ts` and, on PostgreSQL,
`admin-credit-deduction-correction.realdb.test.ts`.

## One outcome per Xero operation row (#4356)

### INV-INT-029

A recorded Xero outcome is never replaced by a worse one, nor lands on another
attempt's claim. Two callers can share one row (#1354).

- **One guard, in the two writers.** `completeXeroSyncOperation` and
  `failXeroSyncOperation` guard every outcome with `outcomeWriteGuard`
  (`xero-operation-outcome-guard.ts`). Only SUCCEEDED lands on SUCCEEDED,
  only SUCCEEDED or PARTIAL on PARTIAL.
- **Every outcome carries its claim (#4373):** the row's id and RUNNING
  claim's `startedAt`, from its start, outbox, REQUEUE or retry claim, or
  late-note re-take (`INV-INT-034`). None lands on another claim's RUNNING
  row.
- **Any other outcome lands only on its own claim's row (#4673, #4686):**
  RUNNING or FAILED under its `startedAt` (a PARTIAL, PARTIAL too), never
  CANCELLED (a withdrawal keeps `startedAt`). One that lost its claim (an
  in-place Retry) is dropped; the queued run writes its own. A dropped
  PARTIAL's Xero object is not linked (that run's keyed call records it):
  audited per delivery, alerted once.
- **A repair's claim is kept too.** The PARTIAL and FAILED refund-note
  repairs mark their RUNNING claim; only SUCCEEDED, or that claim's own
  outcome (`retryClaim`), lands there.
- **A success lands on any row no claim holds,** even one resolved in Xero
  (#4374): the mark stays; a recorded object alerts once per
  operation after commit, re-sent until out (`INV-INT-042`).
  Late notes (`INV-INT-028`, `INV-INT-034`) keep out: audited, alerted.
  A reversal's skip, PARTIAL and replaced success keep out (`keepResolvedByHand`).
- **A refused write leaves the row:** null; the outbox counts refused
  failures skipped. A missing row throws, or logs if guarded. A
  success refused for a later claim records its links, warned.
- **Claims, resets and marks write directly,** guarded; the outbox and
  REQUEUE hand-backs to PENDING touch only their own claim.

Pinned by `xero-sync.test.ts`, `xero-outbox-fail-fast.test.ts`,
`xero-success-after-resolution-alert.test.ts`,
`xero-late-partial-trace.test.ts` and, against real PostgreSQL,
`xero-shared-operation-outcome.realdb.test.ts` and
`xero-late-failure-after-retry.realdb.test.ts`.

### INV-INT-034

An organiser adjustment's credit note that Xero creates after its stalled job
was reset is recorded on the job or surfaced once, never lost (#4655).

- **It lands where a success may.** `recordCreatedOrganiserNote` writes it
  before moving money, in status-guarded `updateMany`s, only on a row
  recording no other note: this run's RUNNING claim; an unresolved FAILED row
  (a reset), re-taken RUNNING under a fresh claim in one write; or an
  unresolved PENDING row (a Retry queued it; the queued run continues). A
  retry never raises a second note.
- **A re-taken row is this run's (#4672):** its outcomes go under the fresh
  claim; Resolve and Retry refuse it while RUNNING; a dead process is reset
  again.
- **Anywhere else it is kept out.** A row resolved by hand, non-replayable,
  held by another claim (or a live row with its key), recording another note
  or closed takes nothing and is not failed. `traceUnrecordedLateNote` warns,
  writes one `xero` audit row
  (`xero.organiser_adjustment_note.late_note_not_recorded`) and sends #4374's
  alert once per note, each step caught.
- **A resolved row is a stated choice:** unlike a plain-resolved refund-note
  row (#4426), it takes no late note: that would move money after an officer
  took over.
- **Money moves only under the run's claim (#4680, #4701).** Each invoice
  void, resize, allocation, settlement, refund payment, or completion with
  nothing allocated or paid reads the row RUNNING under it first
  (`holdsXeroOperationClaim`); lost, the run calls nothing, writes no outcome;
  audited, alerted once if resolved.
- **Limits.** A retry may record the same note via Xero's idempotency key
  (the alert says compare). A process dying before auditing leaves only
  the warning. A call in flight as the claim is lost still completes,
  alerted (#4374).

Pinned by `organiser-extra-note-record.test.ts`,
`organiser-extra-adjustment.test.ts` and, on real PostgreSQL,
`organiser-late-note-after-reset.realdb.test.ts` and
`organiser-run-claim-check.realdb.test.ts`.

## An abandoned inbound reconcile's operation row (#4921 prerequisite)

### INV-INT-038

A later attempt at an inbound Xero webhook reconcile never runs under an
abandoned attempt's claim, and recovers the row that attempt left RUNNING.

- **Nothing else reaps it.** The outbox and the waiting-invoice reaper read
  OUTBOUND rows only; the stale reset is an officer's.
- **Never shared.** `startInboundReconcileOperation`
  (`xero-inbound/reconcile-operation.ts`) starts with
  `shareActiveOperation: false`, so the active-correlation-key clash (#1354)
  is never answered with another attempt's row.
- **Taken over in place.** An INBOUND `WEBHOOK_RECONCILE` row RUNNING past
  `STALE_RUNNING_XERO_OPERATION_MINUTES` is re-claimed under a fresh
  `startedAt` in one `updateMany` guarded on the claim read: of racing
  takeovers, or a takeover and Mark failed, exactly one wins. A loser reads
  again: a row Mark failed ended lets it insert its own.
- **The abandoned claim's late outcome is refused** (`INV-INT-029`) while the
  new claim runs and after it fails or succeeds; only a late success may
  still land on a row no claim holds, as for any row.
- **A live row is left alone.** Any other active row for the key fails the
  attempt as in flight; the event is retried after its backoff.
- **Outbound starts are unchanged.** Only this caller opts out of sharing.

Pinned by `xero-inbound-reconcile-operation.test.ts`, `xero-sync.test.ts`
and, against real PostgreSQL, `xero-inbound-abandoned-operation.realdb.test.ts`.

## A webhook attempt that died mid-flight (#4921)

### INV-INT-039

A provider event whose attempt died after its claim is reprocessed, never lost
as a duplicate and never applied twice by racing takeovers.

- **One lease.** Stripe, SES/SNS and relay mail webhooks (#5520) claim a
  `ProcessedWebhookEvent` row through `webhook-claim-lease.ts`: a COMPLETED claim is a duplicate; a
  PROCESSING one inside `WEBHOOK_PROCESSING_LEASE_MINUTES` forces a provider
  retry (SES answers 503); one past it is taken over in one guarded
  `updateMany`. Completion and release are fenced on the attempt's
  `processingStartedAt`.
- **Xero inbound events are taken over automatically.** The stored-event
  worker first resets events PROCESSING past the same lease to RECEIVED, in
  one `updateMany` guarded on status and the stale `updatedAt`, and the winner
  deletes the event's `xero` dedup row in the same transaction: left in place,
  it would mark the reprocess PROCESSED unapplied. A loser counts it skipped.
- **Replay shares the guard** for a stale PROCESSING event; losing answers
  409. A fresh one is refused.
- **The operation row** the dead attempt left is recovered by `INV-INT-038`.
- **Replays are harmless.** Handlers are idempotent; one SES feedback
  (message id and event type) counts once toward suppression; what
  a report changes is `INV-INT-044`.
- **A poison event stops being retaken.** After three dead attempts (the
  `INV-INT-038` row's `attemptCount`), the worker leaves the event PROCESSING
  and logs an error each run; only Replay retries it.
- **Limits.** One Xero call ends inside the lease (ALP-1198); several may
  not. Xero outcome writes are not fenced, so a live attempt past the lease
  can overlap its successor. SNS's default HTTP/S policy stops retrying within a minute, so
  SES takeover needs the longer delivery policy `CONFIGURATION.md` gives. The
  operation threshold must not exceed the lease.

Pinned by `ses-sns-webhook.test.ts`, `stripe-webhook-events.test.ts`,
`xero-inbound-stale-event-takeover.test.ts`, `email-suppression-replay.test.ts`,
`xero-request-time-limit-windows.test.ts` and, against real PostgreSQL, `xero-inbound-stale-event-takeover.realdb.test.ts`.

## Stored outbox payloads (#3971)

### INV-INT-026

An outbox worker never reads its target from a payload key the persisting
redactor blanks. `startXeroSyncOperation` stores `requestPayload` through
`sanitizeForJson`, the same key denylist as the logs (`INV-PRIV-011`), and the
worker reads the stored row. A redacted key reaches it as `"[REDACTED]"`.

- **Take the id from the row.** A target that is the row's anchor is read from
  `localId`. The membership subscription invoice's charge is read through
  `subscriptionInvoiceChargeId`, and its payload carries no id: its `chargeId`
  matched the Stripe `charge` rule, and every subscription invoice failed.
- **Never weaken the redactor to fit a payload.** Rename the key or anchor the
  row instead.
- **Rows stored before a fix still parse.** A blanked key is ignored, and the
  row's Retry on Xero Operations re-runs it.
- **A completion payload is stored the same way (#5420).**
  `completeXeroSyncOperation` redacts `responsePayload` too, so the invoice
  email outcome the retry fence and booking page read back is stored under
  `invoiceSend...` keys, defined in
  `xero-booking-invoice-outcome.ts`. An older row, its email keys blanked,
  reads as no email fault only where its payment leg ran. Since #5718 the group
  and subscription invoices store theirs there too, and
  `xero-stored-completion-key-census.test.ts` fails on a completion key
  spelled in `src/lib` source that the redactor blanks, unless listed with its
  reason. It cannot see keys from a provider response, a method call or a
  later mutation (its header lists these).

Pinned by `xero-operation-outbox.test.ts`: every queue type's stored payload
must reach its handler with the same arguments as the payload it was queued
with. The retry is pinned by `xero-operation-retry.test.ts` and, against a real
database, `xero-subscription-invoice-retry.realdb.test.ts`. The completion
payload is pinned by `xero-booking-invoice-outcome-contract.test.ts`.

## Alpine Central Server API version (triyder/AlpineClubBookingsNZ#49)

### INV-INT-027

Syncing with the Alpine Central Server runs only while the server's API
version is IDENTICAL to the one this site was built for; otherwise every
server-bound transfer, both ways, is refused locally.

- **One gate, where it cannot be bypassed.** `resolveConnection` in
  `servernz-api.ts` refuses a server-bound request with
  `ServerNzVersionMismatchError` before any request is built; every function
  that reaches the server goes through it, and the only opt-out is the version
  call itself. Callers holding a single-flight claim or attempt counter
  ask first (`checkServerVersion` / `isServerSyncPaused`), so a pause takes no
  claim and burns no attempt.
- **Integer equality, never a float.** `compareServerVersions` in
  `servernz-api-version.ts` is the one comparison: `major.minor` parsed as two
  integers, equal only when both are; `1.10` is not `1.1`; a minor-only
  difference pauses. No version string is read with `Number()` or
  `parseFloat()` (census in `servernz-api-version.test.ts`).
- **Nothing stored says "mismatch".** The row holds the server's last ANSWER
  (`ServerNzSettings.serverVersion`: NULL never asked, `"unknown"` for a 404,
  else `major.minor`); the mismatch is computed on every read against
  `SERVERNZ_EXPECTED_SERVER_VERSION`, so an upgrade changes that constant
  and resets nothing.
- **A failed check never pauses.** Unreachable or refused keeps the stored
  answer and reports "could not check"; a NULL answer allows, after one inline
  check. A 404 is an answer (server predates versioning) and pauses.
- **Shown, and resumes by itself.** The nightly sync checks before its claim,
  so a matching answer resumes syncing unaided; the setup page, lodges panel
  and Daily digest show both numbers while they differ, the Needs Attention
  queue flags it, and a lodge-only recipient gets only that entry, as its own
  template (`INV-PRIV` masking).

Pinned by `servernz-api-version.test.ts`, `servernz-api-version-gate.test.ts`,
`servernz-version-check.test.ts`, `cron-alpine-server-sync.test.ts`,
`club-post-sharing.test.ts`, `club-post-mirror.test.ts`,
`admin-daily-digest-server-version.test.ts`, `admin-pending-counts.test.ts`,
`admin-work-queues.test.tsx`.

## Alpine Central Server free-beds answer (triyder/AlpineClubBookingsNZ#62)

### INV-INT-030
The central server's public lodge search may ask this site how many beds are free at one of its lodges, and the answer is counts only, given only when the club has said yes twice.

- **Two switches, both on.** `GET /api/webhooks/servernz-availability` answers only while the `alpineCentralServer` module is on AND `ServerNzSettings.otherLodgesEnabled` is set; either off is the same 404 as an unknown lodge, so a club that turns the module off (and can no longer reach the setup page) stops answering at once.
- **Signed before read.** The question is verified with the push secret over a route-specific text (`centralAvailabilitySignedText`) within a five-minute window before its query is parsed, and the posts webhook refuses any body that is not a JSON object before its own check, so a captured request of either route cannot be replayed to the other.
- **Counts only.** The body is the free beds per night and their minimum, for the active lodge an administrator has explicitly linked to its central id (`Lodge.centralLodgeId`), a one-lodge club included: there is no automatic one-lodge fallback (owner decision, 24 Oct 2026, #4262); never a guest, member or booking, and every refusal is one 404.

Pinned by `webhooks/servernz-availability/__tests__/route.test.ts`, `webhooks/servernz-posts/__tests__/route.test.ts`, `central-lodge-link.test.ts`.

## A payment deleted in Xero (#4531)

### INV-INT-031
A Xero payment link is retired only when Xero says its payment is DELETED, never because a payload left it out.

- **Absence nominates; Xero decides.** The inbound invoice and credit-note reconcile nominate an active `PAYMENT` link, of a role that document's own reconcile writes, whose payment the payload no longer lists. Only a trusted payload nominates: a `Payments` list whose entries all carry an id, every one not already DELETED a readable amount, and, for an invoice, whose cash `quantifyXeroInvoiceCashCents` finds complete and whose `AmountPaid` equals the listed sum. Retirement needs `GET /Payments/{id}` to report DELETED.
- **Budgeted and deferrable.** One attempt per payment, at most five per run, none past the usage panel's critical threshold or during Xero's daily limit. A deferred or unanswered candidate stays active and marked, and the inbound cron cycle re-checks marked links at most every six hours, five failed answers at most; the event does not fail.
- **The retire.** `active = false` and `metadata.status = "DELETED"`, other fields kept, in one write guarded on the link still being active with the metadata it was read with. Never while an operation that reads the link may run again (`rerunnableOperationWhere`, on its record or the same booking): its retry would pay again. A replay writes nothing.
- **Never re-adopted.** Any inbound write of a payment Xero reports DELETED lands its link inactive. A hand-entered replacement is in the payload and stays active.
- **Backfill.** `scripts/xero-deleted-payment-link-backfill.ts` is report-only by default; `--apply` retires only payments Xero confirms DELETED, through the same write.

Pinned by `xero-deleted-payment-links.test.ts`, `xero-deleted-payment-link-backfill.test.ts`, `xero-inbound-reconciliation.test.ts`, `xero-inbound-audit-summary.test.ts`, `xero-api-usage.test.ts` and, against a real database, `xero-deleted-payment-links.realdb.test.ts`.

## Stripe payments the app did not create (#4532)

### INV-INT-032
A succeeded Stripe payment the app did not create is recorded once and alerted once; it never completes silently.

- **Recognised means routed.** `appPaymentIntentRoute` (`stripe-app-intent-metadata.ts`) is the one definition: a non-empty `bookingId` or `type: "group_settlement"`. Both PaymentIntent wire functions in `stripe.ts` require `AppPaymentIntentMetadata`, and a census holds every Stripe money-object creation (PaymentIntent, Checkout session, Payment Link, invoice, subscription, charge) to those two. Key presence is not recognition: a Payment Link's own `type` or `memberId` metadata is still foreign.
- **One record.** `payment_intent.succeeded` for any other intent writes one `UnrecognisedStripePayment` row: amount in Stripe's smallest unit, currency, created instant, PaymentIntent, charge, Checkout session and Payment Link ids, and the line items (else the intent's description), capped. The unique PaymentIntent id is the claim; a later delivery reads the stored row and asks Stripe nothing. The Checkout read runs before the write, outside any transaction.
- **One alert.** `admin-unrecognised-stripe-payment`, unmuteable and delivery-locked, to Finance editors, claimed once ever per PaymentIntent. A send nobody received releases its copies, gives its own claim back, twice if need be, and fails the event, as does a claim write that threw (#4679): Stripe redelivers; the email cron replays one recipient's lost copy, or all once it claimed one, keeping the claim (#4669). An unstamped claim is a sibling's for the webhook lease less a margin, then taken over and sent, unless a sent marker shows it went out. No card data or payer identity is sent.
- **Nothing else.** The event completes; no booking, settlement, ledger or Xero document is touched, and no advisory lock is taken. Coding the money in Xero is the treasurer's, by hand.

Pinned by `stripe-app-intent-metadata.test.ts`, `unrecognised-stripe-payment.test.ts`, `unrecognised-stripe-payment-email-retry.test.ts`, `caller-retried-alert-replay.test.ts`, `stripe-webhook-alerts.test.ts`, `admin-unrecognised-stripe-payment-alert.test.ts` and, against a real database, `unrecognised-stripe-payment.realdb.test.ts`.

## A succeeded app intent no payment row settles (#4624)

### INV-INT-033
A succeeded PaymentIntent the app created for a booking that matches no PRIMARY payment transaction is recorded once and alerted once; it never completes silently.

- **Where.** `handlePaymentIntentSucceeded` (`stripe-webhook-service.ts`), after the group-settlement, superseded-capture and additional-ask routes and the saved-card attempt adoption: no row names the intent (`APP_INTENT_NO_TRANSACTION`), or the row is not `PRIMARY` (`APP_INTENT_NOT_PRIMARY`). Those routes are the expected cases and never reach it. [`STATE_MACHINES.md`](../STATE_MACHINES.md#a-succeeded-app-intent-no-primary-row-settles-4624) lists every minting flow and whether it can.
- **One record, one alert.** `recordUnmatchedAppStripePayment` reuses `INV-INT-032`'s `UnrecognisedStripePayment` row (with `reason` and the metadata `bookingId`; no Checkout read) and its once-ever key, so one PaymentIntent has one row and one alert whichever case recorded it first; the stored row's reason picks the mail. The alert is `admin-unmatched-app-stripe-payment`: unmuteable, delivery-locked, to Finance editors. Retried as for `INV-INT-032`: by Stripe's redelivery when nobody received it, by the email retry cron for one recipient's lost copy (#4669).
- **Nothing else.** The booking, its payment, ledger, capacity and Xero are untouched, and no advisory lock is taken: matching the money to the booking or refunding it is a person's.

Pinned by `unrecognised-stripe-payment.test.ts`, `unrecognised-stripe-payment-email-retry.test.ts`, `caller-retried-alert-replay.test.ts`, `stripe-webhook-alerts.test.ts` ("#4624"), `admin-unrecognised-stripe-payment-alert.test.ts` and, against a real database, `unrecognised-stripe-payment.realdb.test.ts`.

## Invoicing while Xero is off (#4986)

### INV-INT-040

While the effective `xeroIntegration` module is off, confirming subscription
bills makes app-only charges, and no subscription or joining-fee invoice work is
written (owner decision, 31 Dec 2026, #4519). The Xero worker skips every task
then, so work written would go out unchecked the day Xero comes back.

- **One guard.** `isXeroInvoicingEnabled` (`xero-invoicing-guard.ts`) reads the
  same effective module state as the Xero cron; an unreadable settings row reads
  as off. A missing account mapping is not a stand-in.
- **App-only is for good.** A charge confirmed or approved while Xero is off is
  written with `appOnly` and never gets a Xero invoice, then or once Xero is on.
  The database refuses it an invoice id, and every sender leaves it alone.
- **The officer is told first.** The screen says so before the confirm and in its
  answer. The preview's token carries the mode, so a switch between preview and
  confirm refuses as changed.
- **Retries stay refused.** The screen's charge retry and the Xero Operations
  retry answer 409. A switch-off racing a confirm made with Xero on leaves its
  charges committed; the confirm answers 200 and says they wait for Xero.
- **Approval still succeeds.** It makes the app-only charge and records the
  joining fee as owed (`INV-MONEY-060`), writes no invoice row, and warns the
  officer.
- **Age-group adjustments wait.** None is raised while Xero is off.
- **Work already waiting is shown, not changed.** The screen counts the season's
  QUEUED, PROCESSING and INVOICE_CREATED charges that are not app-only, and tells
  the officer to mark paid members first.

Pinned by `xero-invoicing-guard.test.ts`, the subscription-billing `route.test.ts`,
`membership-nomination.test.ts`, `membership-subscription-confirmation.test.ts`,
`xero-operation-retry.test.ts`, `subscription-billing-panel.test.tsx` and
`subscription-journal-writers.realdb.test.ts`.

## A PENDING outbox row holds a request the outbox can send (#5228)

### INV-INT-041

An outbound Xero row with an outbox queue type is PENDING only while its stored
request is a queued request the outbox can claim and send under that queue
type. Otherwise the outbox skips it on every pass, and nothing fails or
alerts.

- **The column claims.** The outbox builds its claim from the immutable
  `queueType` column and reads the stored request only through
  `readQueuedOutboxRequestFor`. It never routes on another queue type.
- **One guarded write.** Every give-back, Retry requeue and kept-capture
  requeue writes PENDING through `returnOutboxRowToPending`. A still-queued
  request stays (a handler's checkpoint); over an execution request the
  dispatch's claimed queued request is laid back, keeping only stored keys
  that leave its reading unchanged, replacing a claimed value only with an
  execution record, in one compare-and-set on the stored request; with
  neither, nothing is written: the row fails or Retry answers 409.
- **Two more writers, on never-dispatched rows.** WAITING_PAYMENT releases,
  and the supplementary-invoice revive (CANCELLED to PENDING), which refuses a
  request not reading as queued for its column.
- **Stuck rows are not sent from a guess.** The scan leaves out a PENDING row
  whose request names no queue type (`NAMES_NO_QUEUE_TYPE`), so nothing waits
  behind it; the run counts it (`unclaimableRequest`) and the cron run warns.
  The owner's `pnpm run xero:stuck-queued-report --release <ids>` fails
  the reviewed rows only if exactly those are releasable
  (`QUEUED_REQUEST_RELEASED`), keeping request, response, Xero ids and keys. A
  refund note's Retry bills only what is uncovered.
- **No new lock.** Each write is a status- and claim-guarded compare-and-set
  (`INV-LOCK-001`), with no new key, order (`INV-LOCK-002`) or site
  (`INV-LOCK-003`).

Pinned by `xero-outbox-fail-fast.test.ts`, `xero-operation-retry.test.ts`,
`xero-pending-writer-census.test.ts` (every writer), `xero-cron-runner.test.ts`
and, on PostgreSQL, `xero-cooldown-giveback-queued-request.realdb.test.ts`,
`xero-pending-request-transitions.realdb.test.ts`,
`xero-stuck-queued-request.realdb.test.ts`,
`xero-released-refund-current-cap.realdb.test.ts` and
`xero-stale-request-recovery.realdb.test.ts`.

## Once-ever admin alerts held with nothing sent (#5255)

### INV-INT-042

A once-ever admin alert whose claim is held with no email behind it is given
back within 30 minutes, and the sweep never makes it go out twice (owner
decision, 18 Nov 2026).

- **The mark.** `sendAdminAlertOnceEver` claims with `awaitingSendSince` set.
  The alert's own admin emails take the claim once (`takeOnceEverClaim`); each
  writes its `EmailLog` row in one transaction with `confirmAlertCooldownSend`,
  clearing the mark under the claim's stamp. Claim gone: no row, nothing sent.
  A send whose emails recorded nothing gives the claim back.
- **The sweep.** `once-ever-alert-sweep`, first task of the 15-minute payments
  cycle, deletes a claim still marked after 15 minutes, only while its stamp
  and mark stand. The row lock orders that delete against the confirm. So
  #4696's two lost cases (both give-backs fail; the write commits after the
  give-back) are sent by the caller's next run.
- **Raised-once callers** use `sendReplayableAdminAlertOnceEver`, which stores
  the alert as `once-ever-owed:<key>` first. The sweep re-sends it through the
  same claim while none holds it, settles it once kept, and drops it with an
  error after 7 days. `admin-alert-once.ts`'s census puts each caller in one
  group.
- **No new lock.** No advisory key, tier or order (`INV-LOCK-001`,
  `INV-LOCK-002`); the `AlertCooldown` row lock serialises, registered in the
  writer index (`INV-LOCK-003`). The confirm holds no provider call.
- **Known limits, not owner-accepted:** an alert raised while every database
  write fails is kept on disk by `INV-INT-046`; an email row a crash leaves
  `QUEUED` is settled by `INV-INT-043`; if one recipient's row write fails while another's
  commits, the claim is kept and that recipient gets nothing, with no `FAILED`
  row to retry.

Pinned by `admin-alert-once-lost-cases.test.ts`, `admin-alert-once.test.ts`,
`admin-alert-once-sweep.test.ts`, `admin-alert-once-replayable.test.ts`,
`admin-alert-once-census.test.ts`, `alert-cooldown.test.ts`,
`attempt-log-once-ever-claim.test.ts` and, against real PostgreSQL,
`admin-alert-once-sweep.realdb.test.ts`.

## Emails a crash left QUEUED (#5298)

### INV-INT-043

After a crash, only a `QUEUED` email provably never handed to the mail server can be
resent automatically (#5298).

- **Claim.** The sender must win `PENDING` at attempt 1 to `STARTED` before sending;
  `handover_lost` sends nothing. Sender and replay writes check row ownership. Retry
  claims write `STARTED`.
- **Sweep.** Each 30-minute retry run checks up to 50 rows past
  `strandedQueuedAfterMs()`, ignoring rows older than seven days. Guarding each write
  against the row as read, it releases unclaimed first attempts for owner-retried alerts
  to their owner; otherwise it queues retained bodies for replay or flags **Never sent**
  without one. All others, including legacy rows and ambiguous commits, are flagged
  `UNCONFIRMED`. Both flags alert officers. Only an officer's **Try again** resends
  unconfirmed mail, with a duplicate warning; failure repeats flag and alert (ALP-1121).
  Unconfirmed keyed mail counts as told, not sent, whatever stops a second copy.
- **Callers.** `handover_lost` counts as owed to the retry job, except for
  owner-retried alerts. If another recipient received the alert or the job
  holds another copy, the sender hands lost copies to the job because the owner stops
  retrying.
- **No new lock** (`INV-LOCK-001`); in the writer index (`INV-LOCK-003`).
- **Known limits.** Only a log line records a lost copy the sender hands to the job if
  that write fails or the sweep claimed the row first. Late replay SENTs store no
  mail-server id; their bounces match no row. Release depends on the owner retrying: a
  past-cutoff marker beyond its hard ceiling clears unsent. `owedOfficerAlertOutcome`
  alerts (bump, waitlist, hold-ended cancellation, saved-card-unusable) may arrive twice
  after a crash (at-least-once). Classifying them as owner-retried
  would lose alerts when every hand-over fails without a crash.

Pinned by `handover.test.ts`, `durable-email-idempotency.test.ts`,
`cron-email-retry.test.ts`,
`email-failure-review-queue.test.ts`, `email-deliverability-section.test.tsx`,
`admin-alert-audience.test.ts`, `admin-alert-once-census.test.ts` and
`stranded-queued-email.realdb.test.ts` (PostgreSQL).

## Bounce and complaint reports (#5469)

### INV-INT-044

A bounce or complaint report changes only what it names: the address's
suppression and, for a bounce, the one email it is about (owner decisions,
27 and 28 Nov 2026).

- **One event, one rule.** Each mail service's adapter turns its report into
  a `DeliveryFeedbackEvent`; `applyDeliveryFeedback`
  (`email/delivery-feedback.ts`) alone acts on it; SES's is
  `email/ses-feedback.ts`; relay services' `email/mail-feedback/` (#5520).
- **The id is stored at send** in `EmailLog.providerMessageId` by both send
  paths, for SES and a declared relay service (`provider-message-id.ts`):
  the documented id its reply carries, or Postmark's metadata tag.
- **Which email.** The stored id, else the report's Message-ID header, warning
  when that row's stored id differs. Never the address.
- **A bounce** marks that row `BOUNCED`. **A complaint** marks nothing;
  officers get `admin-email-complaint` once per report for each address it
  names (D6), through `sendReplayableAdminAlertOnceEver`
  keyed on suppression row, report and lifts, never address. Unstored and
  unsent, it throws. **"Not spam"** changes nothing (D5).
- **A lifted block withdraws every copy**, replays included
  (`findStandingEmailBlock`, #5568); a later block revives none.
- **Suppression is unchanged**, decided by the event's kind, and stops
  pending sends: the email core and the retry job check it first.
- **Replays are harmless:** the row is already `BOUNCED`, the suppression
  is not counted twice, and the alert claim is kept.
- **No new lock:** one status-guarded update (`INV-LOCK-001`).
- **Limits.** Rows with no stored id match only by header. The previous
  release marks every row during a switchover. Old marks stay. No alert
  for a muted template or empty audience; a crash
  before the store, after the redeliveries end, loses it. Alerts
  raised, or lifts made, before #5568 can misfire or be missed.

Pinned by `ses-feedback-named-message.test.ts`,
`ses-feedback-adapter.test.ts`, `mail-feedback-adapters.test.ts`,
`provider-message-id.test.ts`,
`cron-email-retry.test.ts`, `phase6a-notifications.test.ts` and
`complaint-alert-replay.realdb.test.ts`.

## Owed alerts kept on disk during a database outage (#5297)

### INV-INT-046

An owed admin alert the database refuses is kept on local disk and sent once
the database answers, never twice (owner decision, 20 Nov 2026).

- **Spool.** `markAlertOwedOrSpool` (`admin-alert-spool.ts`) writes the owed
  row; if that throws, it writes the same fields to
  `ADMIN_ALERT_SPOOL_DIR`, one file per key (`sha256` of it): a temporary
  file, synced, renamed over. A repeat overwrites. Raised-once alerts
  (`INV-INT-042`) and the Internet Banking hold's owed marker use it. Disk
  refused too: logged only, as before; only then is it unstored for
  `throwIfUnstored` (`INV-INT-044`).
- **No second channel.** The spool never sends: a direct send would have no
  claim or `EmailLog` row. The error log line (Sentry when configured) is the
  signal as it fires.
- **Ingest.** The once-ever alert sweep renames each file to a claim (one it
  cannot rename is skipped), writes it through create-only `markAlertOwed`
  stamped when spooled, then deletes the claim or renames it aside, never
  re-read. A crash's claim is handed back after an hour. Sends go only through
  the once-ever claim: an alert sent meanwhile is settled unsent, a lost-reply
  claim given back after 15 minutes, a `QUEUED` email row `INV-INT-043`'s.
  The 7-day give-up runs from the spool time, file included.
- **Privacy.** A file holds exactly the owed row's fields: ids, cents and
  error text. Mode 0600 in a 0700 directory, outside anything web-served, not
  backed up, deleted once ingested, at most 500 files; an unreadable one is
  logged and deleted.
- **Storage.** The `admin_alert_spool` volume on every app container
  outlives restarts and swaps.
- **No lock.** Create-only rows; no advisory key (`INV-LOCK-001`), in the
  writer index (`INV-LOCK-003`).
- **Known limit:** a full disk then leaves the log as the only record.

Pinned by `admin-alert-spool.test.ts`, `admin-alert-once-sweep.test.ts`,
`admin-alert-once-replayable.test.ts`, `internet-banking-payment-cron.test.ts`
and `admin-alert-db-outage.realdb.test.ts` (PostgreSQL).

## A relay mail service's reports (#5520)

### INV-INT-047

A relay mail service's bounce or complaint report changes nothing unless the
service is the declared one, its webhook is connected and the report passes
that service's authenticity check.

- **One route,** `/api/webhooks/mail-feedback/<service>`, for SMTP2GO,
  Mailgun, Postmark, SendGrid and Resend (`email/mail-feedback/webhook.ts`):
  rate limited, body bounded, then one 401, nothing parsed, when the service
  is not the one `EMAIL_RELAY_SERVICE` declares, its secret is not stored
  (`mail-feedback` credentials: Full Admin, write-only, removable at the
  version shown) or the check fails.
- **The check is the service's own,** constant-time and fail-closed
  (`email/mail-feedback/verify.ts`): Mailgun's HMAC over timestamp and token,
  SendGrid's ECDSA over timestamp and body, Resend's Svix HMAC with a
  five-minute window, and for SMTP2GO and Postmark, which do not sign, the
  generated password in the webhook address. A stored secret is shape-checked
  on entry.
- **Not a bounce:** an event the service is still retrying, and a service
  declining to send to an address on its own list (Mailgun `suppress-*`,
  SendGrid `dropped`, SMTP2GO `reject`, Resend `Suppressed`), change nothing
  and claim no lease but Mailgun's token. Mailgun's `permanent` blocks only with
  `reason: "bounce"`.
- **Idempotent:** each report acted on claims the `INV-INT-039` lease by its
  own id (SMTP2GO's: a digest of email id, recipient, event and time);
  Mailgun's, which signs no report body, by its signed token too, so a used
  token carries no other report; what it changes is `INV-INT-044`. A failed
  report answers 500; its batch continues.
- **Limits.** Matching by Message-ID misses an email whose header the service
  replaced; the address is still blocked. A crash between the rule and the
  lease's completion reapplies the report on takeover. An email the service
  declined to send still reads as sent.

Pinned by `mail-feedback-webhook.test.ts`, `mail-feedback-verify.test.ts`,
`mail-feedback-adapters.test.ts`, `mail-feedback-setup.test.ts` and
`api-route-boundaries.test.ts`.

## Bounces read from the club's mailbox (#5517)

### INV-INT-048

A "delivery failed" message in the club's bounce mailbox changes something
only when it names an email the app sent, to that address.

- **One adapter.** `email/mailbox-bounce-feedback.ts` turns a standard
  delivery status notification (`email/delivery-status-notification.ts`)
  into the `INV-INT-044` event. A delay warning is not a bounce.
- **Forgery.** The failed recipient must be the `to` of an `EmailLog` row,
  sent within 30 days and still markable, whose Message-ID the report
  returns. That id is random: only its recipient can name it. The event
  names only that row and address.
- **Kind.** `5.x.x` is permanent, `4.x.x` on a failed recipient temporary,
  under the existing threshold. No complaints.
- **Counted once.** One transaction marks the row `BOUNCED` and, only when
  that mark moved the row, writes the suppression: a repeat read or
  overlapping run changes nothing.
- **The job** (`email/bounce-mailbox-job.ts`, every 30 minutes) is SKIPPED
  with no mailbox (see `INV-INT-057`). Over TLS it lists only the
  window's mail and reads only reports' first 256 KiB, 200 messages a run, under
  a session deadline. It saves UIDVALIDITY and the last finished UID, guarded on
  the mailbox and position read. A failure records a fixed outcome.
- **In the mailbox** it only flags each handled bounce report `\Seen`.
  Fetches peek: other mail is untouched and only counted, with the
  position.
- **The password** is in the credential store. A new server or user name
  needs it in the same save, claimed on the server read; the job reads both
  in one uncached snapshot. The server must resolve only to public
  addresses. Changes need a recently signed-in Full Admin.
- **No new lock** (`INV-LOCK-001`): guarded updates only.
- **Limits.** Non-standard bounces are unread; a refused flag fails nothing.

Pinned by `delivery-status-notification.test.ts`,
`mailbox-bounce-feedback.test.ts` and the `bounce-mailbox*.test.ts` suites,
one on PostgreSQL.

### INV-INT-049

Stripe's balance transactions and payouts are evidence the app reads and
stores; it never changes them, and never infers one from another fact.

- **One sweep.** The payments cron's `stripe-balance-evidence` job
  (`stripe-balance-evidence-sync.ts`) and its `--since` back-fill read
  Stripe through read-only wrappers (`stripe-balance-read.ts`). A pull, not
  webhooks. A club with Stripe unconfigured runs nothing.
- **Read first.** Every Stripe call comes before the first write, and no
  transaction is open while Stripe is called.
- **Stored once.** A balance transaction is one insert-only row keyed by
  Stripe's id; a repeat or racing sweep stores nothing more. A payout head's
  status moves only forward, claimed on the status read.
- **As Stripe sent it.** Integer cents, `amount - fee = net`, `fee_details`
  summing to `fee`, currency as sent. A row that breaks a rule, or a payout
  status the app does not know, is refused and counted, never stored. The
  intent, refund and payout ids come only from the transaction's own source.
- **Matched by id.** `classifyStripeBalanceTransaction` is the one
  classification: R06 and R12 by event key, a payment the app did not create
  by its intent or charge, a dispute by category or id. Never by amount or
  time.
- **Never guessed.** The clearing report attributes a payout only from
  Stripe's own listing of it; a manual, unreconciled or unlistable payout is
  reported as unattributable, with the reason.
- **A refused read, or one past its time budget,** is a warning on Background
  Jobs, not a failure, and writes nothing. A report that cannot vouch for its
  range says `INCOMPLETE`, never balanced.

Pinned by `stripe-balance-evidence.test.ts`,
`stripe-balance-classification.test.ts`, `stripe-clearing-report.test.ts`,
`stripe-balance-evidence-sync.test.ts` and the two `realdb` suites of those
names on PostgreSQL.

## Xero grouping by subscription category (#5476)

### INV-INT-050

A club may put members in existing Xero contact groups by their
subscription category, beside the type and age axis.

- **Opt in.** `XeroSubscriptionCategoryGroup` maps a category to one existing
  Xero group; no row means the axis is off and nothing changes. Mapping and
  clearing are finance edit, audited `XERO_CATEGORY_GROUP_SET` and
  `XERO_CATEGORY_GROUP_CLEARED`.
- **Which category.** The member's current-season
  `SeasonalMembershipAssignment.subscriptionCategoryId`, at the same season as
  the type axis. Null, or no assignment, is Individual, which may be mapped.
  Until the new season's category is set, a sync groups the member as
  Individual, as the type axis falls back to the default type.
- **Placement.** A member is added to their category's group and removed from
  every other mapped group. A member whose category has no group is removed
  from all of them and added to none.
- **One axis per group.** A group a `XeroContactGroupRule` names is refused as
  a category group (409), and the reverse. The check takes no lock, so two
  officers saving one group to both axes at once can both succeed; the merge
  (`INV-INT-051`) still never removes a group either axis keeps.
- **Leaving members behind.** Clearing a mapping, re-pointing it, or deleting
  the category (its mapping cascades; the delete audit names it) takes that
  group out of the universe: nobody is removed from it, now or later.
- **No automatic re-sync.** A mapping change, and a new season, re-groups
  nobody. Members move on their next trigger (a current-season category,
  type or age change; the bulk category save reconciles every changed member
  once a category is mapped) or by the dry-run-first bulk re-sync
  (`INV-INT-015`).
- **Not portable.** Group ids belong to one Xero organisation, so mappings
  are not in Export & Import.

Pinned by `xero-member-grouping.test.ts`, `xero-member-grouping-loaders.test.ts`,
`xero-category-groups-sync.test.ts` and the member-grouping `route.test.ts`.

### INV-INT-051

Both grouping axes are planned against one read of the contact and merged,
and a club that maps no category writes exactly what it wrote before.

- **One read.** `syncManagedXeroContactGroupForMember` reads the contact once,
  plans each axis with `planMemberGroupingSync` and merges them with
  `planMemberGroupingAxes`: at most one add per axis, type first, each under
  its own add key; removals are either axis's, less any group either axis
  keeps the member in. The rest of `INV-INT-014` holds per add.
- **Unchanged without a mapping.** The ledger payload and its idempotency
  key, the rules fingerprint and the planned digest are byte-identical to the
  pre-category code while no category is mapped. A mapping, a re-pointed
  mapping or a planned category add moves them, so a dry run recorded before
  the change is refused (`rules_changed`).
- **Off the outbox.** Like the type axis, the sync calls Xero directly,
  outside transactions, through `callXeroApi`'s retry and rate limits. A
  failure is a `FAILED` ledger row; repair is the dry run and bulk re-sync.

Pinned by `xero-category-groups-sync.test.ts`, `xero-member-grouping.test.ts`
and `xero-member-grouping-resync.test.ts`.

## Google and Microsoft bounce mailbox sign-in (#5518)

### INV-INT-052

A Google Workspace or Gmail, or Microsoft 365 or Outlook, bounce mailbox
(#5518) is read by the `INV-INT-048` job, signing in by OAuth through the
club's own app registration, never a shared one (`INV-CONFIG-001`).

- **Scopes.** Google `https://mail.google.com/`, the only one that opens IMAP;
  Microsoft `IMAP.AccessAsUser.All` with `offline_access`; both with
  `openid email`. The account that signed in is the mailbox, its address
  from the token endpoint's id token.
- **Sign-in.** Authorization code with PKCE and the client secret. Both
  halves need a recently signed-in Full Admin; the start needs four minutes
  of that proof left and stores one encrypted pending sign-in expiring with
  it. The callback needs the `state` in its cookie and the pending sign-in,
  from the same admin; after that every unconnected end removes it, by
  version. One never returned to stays until a newer start, a save or a
  turn-off; the status says only that one is stored, and with no mailbox
  the card's cancel is the turn-off. It marks it exchanging, by version, before the one code exchange,
  then claims it and writes the mailbox, secret and refresh token in one
  transaction, removing any password.
- **Server.** The provider's fixed IMAP host, whatever the row says; a run's
  write is guarded on that mailbox.
- **Refresh.** Each run turns the refresh token into an access token first.
  Revoked or expired access records `SIGN_IN_FAILED`; a refresh token
  Microsoft replaces is stored, claimed on the one spent, or the run stops.
- **One method.** A password save or turn-off removes every OAuth secret; a
  dropped Google grant is then cancelled (`INV-INT-056`).
- **Screen.** Never shows a secret; the callback's result is a fixed code.

Pinned by `bounce-mailbox-oauth.test.ts`, `bounce-mailbox-sign-in.test.ts`,
`bounce-mailbox-config.test.ts`, `bounce-mailbox-job.test.ts` and the
sign-in route tests.

## The interim Stripe fee and payout poster (#4997)

### INV-INT-053

Stripe's fees and payouts reach Xero once each, keyed by Stripe's own ids,
and a locked period re-dates a fee but holds a payout (owner, 11 Nov 2026).

- **Off by default.** No `StripeXeroPostingSettings.postFrom` (the start date
  and switch, never M8's journal switch) queues nothing; nothing before it
  posts, except a transferred payout's return. A switch-off's cancelled
  posting is never re-sent.
- **Released by sandbox capture.** While `STRIPE_XERO_SANDBOX_CAPTURE` is null the
  switch reads off and no start date saves; only the capture's pull request
  sets it.
- **One writer.** `saveStripeXeroPostingSettings`, finance edit: a new start
  date needs every prerequisite and a ticked preview whose digest matches.
- **What posts.** Every fee on the club's Stripe balance in its currency,
  dispute fees excepted (#4911); each paid automatic payout as one
  whole-payout transfer; each return of a transferred payout as
  one opposite transfer.
- **Once.** The insert-only `StripeXeroPosting` row, unique on kind and Stripe
  id, inserted with its operation in one transaction, is the only claim. The
  Xero key is the fact's key, document date and body hash; the reference is
  `<Stripe id> <Stripe date>`. Before creating, or cancelling after an
  earlier send, a run adopts what that exact reference finds, never by amount
  or date.
- **Locks.** A fee on or before Xero's lock is sent dated the first open day
  (`firstOpenXeroDocumentDate`), re-dated after a definite lock refusal only,
  at most three times, else `XERO_PERIOD_LOCK_UNEXPLAINED`. A payout or return
  there is never sent or re-dated: `XERO_PERIOD_LOCKED` until Retry or
  Resolve in Xero.
- **Tax.** GST only from Stripe's `tax` components or the fee's R16, under
  the club's tax categories (`INV-CONFIG-008`), registration read on the
  Stripe date.
- **Lock-free.** No Xero call in a transaction; no advisory lock.

Pinned by `stripe-xero-posting-plan.test.ts`,
`stripe-xero-posting-settings.test.ts`,
`xero-stripe-provider-postings.test.ts`, `xero-period-lock-guard.test.ts` and
`xero-stripe-provider-postings.realdb.test.ts`.

## A failed card refund's reversal resolved by hand (ALP-1102)

### INV-INT-054

**Related: `INV-PAY-151`** (the reversal), **`INV-INT-025`**,
**`INV-INT-028`** and **`INV-ADDPAY-069`** (the voided notes it uncovers).

"Resolved by hand" does not say whether a failed card refund's reversal invoice
was made in Xero, so an officer says so.

- **One of two answers.** The invoice's number links it as the worker does, so
  the failed refund's credit note stops covering other refunds. None made: it
  goes on covering.
- **Unsaid is pending.** A row resolved without saying (older releases) counts
  as still on its way, stays on the active failure list and in its counts, and
  blocks answers on that payment's voided notes.
- **Checked first.** `verifyHandMadeReversalInvoice`, before any transaction:
  an approved or paid sales invoice, the booking's contact, exactly the reversed
  cents and currency, not the booking's own, recorded here for nothing else.
- **Uncovered money is asked about, not raised** (limits: `card-refund-void-settle.ts`). In the same transaction the
  payment's voided notes take it (`askAgainForReturnedMoney`), whatever was
  answered, each up to its amount less what earlier answers noted
  (`cardRefundVoidSettledCents`, which never comes down). "None needed" is asked
  again whole; a new or recorded note, for the rest only. Other money is raised
  as any missing note.
- **Once.** Under `lock(1)`, then the Payment row; any change to the row since
  the officer opened it (`operationUpdatedAt`) refuses with a 409. "None" may
  give way to a number. A resolved row keeps its first officer, time and reason.
  Refusals are audited.
- **Replaced only once voided** (ALP-1160). Once every invoice recorded for the
  close has status voided or deleted (never by `active`), another number is
  taken, not "none". A finished row keeps its status, invoice and mark.
- **The app's own late invoice is never linked over an answer**:
  `INV-INT-055`.

Pinned by `card-refund-void-hand-resolved-reversal.realdb.test.ts`,
`card-refund-void-replaced-reversal.realdb.test.ts`,
`xero-resolve-reversal-invoice.test.ts`, `card-refund-void-settle.test.ts` and
`xero-operation-routes.test.ts`.

### INV-INT-055

**Related: `INV-INT-054`**, **`INV-INT-029`** and **`INV-INT-025`**.

A failed card refund's reversal invoice that Xero made and the app did not
record is named on its row, and no run of the app makes another.

- **When.** Its record failed; an officer answered first (a "none was made" is
  taken back); or it is on record as another failed refund's reversal: one
  invoice reverses one refund.
- **How it is named.** Code `REVERSAL_INVOICE_UNRECORDED`, a message, and
  `unrecordedReversalInvoiceId` in the response payload; never `xeroObjectId`,
  which says recorded. Texts give the Xero id and link, never the number: the
  redactor blanks a text with eight digits.
- **Written at once.** An unresolved row becomes FAILED in the same
  guarded write, and loses any other run's claim, so nothing later lands on it
  unless that run records first.
- **Not run again.** Retry, Requeue and Retry all refuse it, in
  `getXeroOperationRetryMeta` and in the write that queues the row. Mark failed
  and the stale reset keep the code.
- **An officer ends it.** The named invoice's own number is accepted, unless it
  is another refund's. Any other answer, only once Xero shows
  it voided or deleted, or it is another refund's. Unread is refused.
- **Cleared** by the officer's claim, or a run that records its invoice, which
  takes the FAILED row back. One that replaces a different name reports it;
  another refund's invoice never replaces one.
- **Read in Xero before every receipt**, or a resolve without one: a voided one
  (officers are told) or one an officer gave takes none.
- **A run whose close has another reversal on record** links nothing, reports
  its invoice and fails its row; Retry finishes the one on record, unless voided.

Limits: `docs/CONCURRENCY_AND_LOCKING.md`.

Pinned by `xero-reversal-invoice-record.test.ts`,
`xero-resolve-reversal-invoice.test.ts`, `xero-operation-retry.test.ts`,
`xero-failure-explanation.test.ts` and
`card-refund-void-hand-resolved-reversal.realdb.test.ts`.

## Cancelling a bounce mailbox's Google access (ALP-1172)

### INV-INT-056

Deleting the stored refresh token (`INV-INT-052`) does not end a Google grant:
an old backup's copy, with its key, would still work. So a turn-off, password
save, or finished sign-in to another account or Microsoft that drops a stored
Google grant asks Google to revoke it.

- **Only the live site** (`INV-CONFIG-003`). A restored copy holds the live
  site's grant, so a copy or undeclared site never asks, and says so.
- **After the commit.** The token is read under the settings row's lock before
  deletion. Google is asked once, holding no lock, five seconds at most.
- **The change stands whatever Google answers.** Only HTTP 200 is confirmed.
  The change's audit row names the account; a second, and the screen, give the
  answer; no second row means not confirmed. Unless confirmed, the screen says
  to remove the access at Google; where Google was not asked, only if no other
  site uses it.
- **Never for the same account.** Google revokes an account's whole grant to a
  Google Cloud project, whichever app holds it, so when the same address signs
  in again nothing is revoked, and the screen says so.
- **The token** goes in the request body only: never an address, log, audit
  row or error.
- **Limits.** Not revoked: a sign-in that lost its claim, gave no verified
  address or failed here after Google's exchange (its token was never stored,
  and may share a live grant), and a grant a database restore replaces. A new
  access may be cancelled, until signing in again, when Google has renamed the
  account, or it reconnects during a revocation.
- **Microsoft** offers no equivalent: the club removes that itself.

Google's rule:
["Token revocation"](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke).
Pinned by `bounce-mailbox-oauth.test.ts`, `bounce-mailbox-config.test.ts`,
`bounce-mailbox-sign-in.test.ts` and `bounce-mailbox.realdb.test.ts`.

## Only the live site reads the bounce mailbox (ALP-1181)

### INV-INT-057

A copy restored from the live database, with the live key, can open the club's
bounce mailbox, and reading marks each report as read there. So the job reads it
only on a site declared as the club's live one.

- **One question.** `whyNotTheLiveSite()` (`email/bounce-mailbox-live-site.ts`)
  answers it for the job, the card and `INV-INT-056`, from the environment role
  (`INV-CONFIG-003`), never a guess.
- **A copy** is SKIPPED, a normal outcome. **An unconfirmed role** (missing,
  invalid, or its override unreadable) fails the run, as `INV-CONFIG-004` treats
  email: it may be the live site, losing bounces. With no mailbox named, every
  site is SKIPPED.
- **Before anything else.** The role is asked before the stored secret is used:
  no token is refreshed, nothing connects, no flag, position or check is written.
- **The card says so**, with the reason and what to do. A last check may have come
  with the restored database.
- **Signing in, saving and turning off** work on any site, as an
  administrator's own act.
- **What a copy could have ended.** On the providers' published pages, using a
  refresh token does not end it, so a copy's refresh would not have cut the live
  site off. Signing in is different: Google keeps 100 refresh tokens for each
  account and client id, and a new one past that ends the oldest.
- **Limits.** The role is asked once a run. A copy declared `production` is the
  live site to this rule. Neither provider was tested live.

Providers' rules:
[Microsoft](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens),
[Google](https://developers.google.com/identity/protocols/oauth2#expiration).
Pinned by `bounce-mailbox-job.test.ts`, `bounce-mailbox-config.test.ts`,
`bounce-mailbox-section.test.tsx` and `bounce-mailbox.realdb.test.ts`.

## A create Xero never answered is not sent again unseen (ALP-1198)

### INV-INT-058

Xero forgets a key in 6 minutes. One maybe landed is never resent.

- **Unanswered:** a time-out, dropped connection or 5xx on any try
  (`XERO_WRITE_UNANSWERED`), or a dead worker (`ORPHANED_STALE_RUNNING`). Not
  a refusal, unopened connection or read.
- **What it holds.** A queued copy closes CANCELLED
  unsent. A payment's other refund notes and a group's replacement invoice wait
  PENDING. Self-heal, Retry all and booking repair never repeat it, nor a
  PARTIAL row whose payment or allocation went unanswered. A later run or
  officer settles it; a late answer, a stale reset's.
- **A note's Retry has its own row,** grouped by the original it names. Only
  the last unanswered send is retried, none while one runs; settling it settles
  earlier ones.
- **It pauses** like 5xx.
- **Officers are told once** per money document (`INV-INT-042`).
- **Resolve asks which, however it failed.** Its number, or "billed
  another way": not for a booking's that Xero may have (`createMayBeInXero`) and
  a Retry settles. Refused: a number naming another
  booking or membership fee; a group's invoice (void, Retry); entrance
  fees, subscriptions, age-group credits (Retry looks first).
- **One named invoice per booking;** any run links it. Retry keeps
  unanswered totals: accept those, or today's.
- **Booking cancelled:** closed only once Xero shows none.
- **Finance's task commits with the link** (`INV-PAY-194`).
- **A repeated allocation looks first.**
- **Card payments.** The credit-release sweep repeats none. A booking invoice's
  Retry looks first, by reference; closes on an amount-only match, asking
  finance; links its payment once read back live.
- **Not held:** updates, voids, removals; creates that look first
  (`LOOKS_IN_XERO_FIRST`); extra invoices (`INV-PAY-183`).
- **Limits.** Death before sending, contact failure: can hold.

Pinned by `xero-request-time-limit.test.ts`, `xero-unanswered-write.test.ts`,
`xero-unanswered-exit.test.ts`, `xero-unanswered-write-alert.test.ts`,
`xero-operation-outbox.test.ts`,
`xero-held-documents-both-answers.realdb.test.ts`,
`xero-unclear-endings.realdb.test.ts`, `xero-resolve-invoice.test.ts`,
`xero-resolve-refused-invoice.realdb.test.ts`,
`xero-unanswered-answers.realdb.test.ts`.

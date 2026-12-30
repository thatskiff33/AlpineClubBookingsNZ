import {
  AdminReviewStatus,
  BookingStatus,
  Prisma,
  type BedAllocation,
} from "@prisma/client";

import { isSchoolGroupBooking } from "@/lib/school-group-booking";
import {
  buildFirstFitBedAllocationPlan,
  type BedAllocationBooking,
  type BedAllocationDisplacement,
  type BedAllocationRoom,
} from "@/lib/bed-allocation";
import { isAdultAgeTier } from "@/lib/bed-allocation-age-mix";
import { createAuditLog } from "@/lib/audit";
import { reportBedAllocationInvariantViolation } from "@/lib/bed-allocation-diagnostics";
import {
  dropRowsOnCustodianHeldBedNights,
  dropRowsOnOccupiedBedNights,
  dropRowsOnWholeLodgeHeldNights,
} from "@/lib/bed-allocation-write-rechecks";
import { bookingHoldsCapacity } from "@/lib/booking-status";
import {
  sameOwnerSplitSiblingWhere,
  splitBookingParties,
} from "@/lib/split-guest-children";
import {
  addDaysDateOnly,
  eachDateOnlyInRange,
  formatDateOnly,
} from "@/lib/date-only";
import { isEffectiveModuleEnabled } from "@/lib/admin-modules";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import {
  custodianOccupiedBedNightsForPlanner,
  findCustodianBedHolds,
} from "@/lib/custodian-occupancy";
import {
  findBlockingWholeLodgeHolds,
  wholeLodgeHoldOccupiedBedNightsForPlanner,
} from "@/lib/exclusive-hold-occupancy";
import { lodgeNullTolerantScope } from "@/lib/lodges";
import logger from "@/lib/logger";
import { OPERATIONALLY_PRESENT_GUEST_WHERE } from "@/lib/member-guest-consent";
import { prisma } from "@/lib/prisma";
import { resolveEffectiveBedAllocationSettings } from "@/lib/bed-allocation-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { assertGlobalLockHeld } from "@/lib/global-lock-held";
import { assertLodgeCapacityLockHeld } from "@/lib/lodge-capacity-lock";

type BedAllocationLifecycleDb = Prisma.TransactionClient | typeof prisma;

// Statuses whose bookings may own a per-night BedAllocation row.
//
// This is a deliberate superset of CAPACITY_HOLDING_BOOKING_STATUSES (in
// booking-status.ts). Every capacity-holding status appears here, plus the
// provisional/offered "pre-assignment" statuses (PENDING, PAYMENT_PENDING,
// WAITLIST_OFFERED) that may be assigned a bed before they commit lodge
// capacity. The two sets are kept distinct on purpose; the ownership boundary
// is locked down by booking-status-bed-allocation-ownership.test.ts (issue
// #813), so any change here must keep capacity-holding ⊆ bed-allocatable.
export const BED_ALLOCATABLE_BOOKING_STATUSES = [
  BookingStatus.PENDING,
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
  BookingStatus.COMPLETED,
  BookingStatus.AWAITING_REVIEW,
  BookingStatus.WAITLIST_OFFERED,
] as const;

/**
 * Cap on how many pruned `BedAllocation` rows an audit entry records verbatim
 * (#2285 review). Setting an exclusive whole-lodge hold destroys every per-bed
 * row the booking owns — including manually placed and admin-approved ones —
 * and a deleted row otherwise leaves no trace of WHAT it was, so both prune
 * sites (the admin toggle route and the school-approval conversion) list the
 * removed rows in their audit metadata.
 *
 * The value is pinned to the audit layer's own `MAX_METADATA_ARRAY_ITEMS`
 * (`src/lib/audit.ts`): the sanitiser silently truncates any metadata array
 * past 50 entries and replaces the WHOLE metadata blob with a short preview
 * once the serialised JSON passes its size budget — so reading more rows than
 * this would not preserve them, and could cost the entries that DO fit. A
 * whole-lodge group is guests × nights and will routinely exceed it, so the
 * exact figure is always recorded alongside as `deletedCount` and a
 * `removedAllocationsTruncated` flag says the list is partial.
 */
export const MAX_AUDITED_PRUNED_ALLOCATIONS = 50;

interface BedAllocationLifecycleRange {
  checkIn: Date;
  checkOut: Date;
}

export interface BedAllocationLifecycleResult {
  enabled: boolean;
  deletedCount: number;
  createdCount: number;
  // Second occupants promoted to primary because the prune removed a shared
  // double's primary from another booking (#1750). Assertable via the reconcile
  // return, not only via the update spy.
  promotedCount: number;
}

export interface OrphanedBedNight {
  bedId: string;
  stayDate: Date;
}

/**
 * Promote the surviving second occupant to primary on each bed-night that just
 * lost its primary — a board delete (#1743), a board move of the primary to
 * another bed, or a cross-booking lifecycle prune (#1750). Without this, a lone
 * `isSecondOccupant=true` row is a safe dead-end (visible, no constraint
 * violation) but the orphan guard in `resolveSecondOccupant` blocks every new
 * placement on that bed-night until it is manually removed.
 *
 * The gate is `isSecondOccupant` only, NEVER the denormalized `bedType` of the
 * removed primary OR the survivor: AUTO-created rows carry the default SINGLE
 * even on a real DOUBLE (#1749), so trusting that type would skip the promotion
 * the partner needs — the exact failure #1749's "never trust denormalized
 * bedType" fix targeted, here in the REPAIR mechanism where declining silently
 * dead-ends the bed-night behind the orphan guard forever. A second-occupant row
 * can only exist on a genuine shared DOUBLE (`resolveSecondOccupant` checks the
 * live bed + the partial index enforces it), so the `isSecondOccupant=true`
 * lookup finds nothing on any other bed and nothing is written. The JS re-check
 * of `partner.isSecondOccupant` (the WHERE clause is the real gate) keeps a test
 * mock — whose `findFirst` ignores the WHERE — from fabricating a promotion.
 *
 * Runs on the supplied client so the caller's transaction wraps delete/move +
 * flip atomically. The removed primary must already be gone, so the flip to
 * `isSecondOccupant=false` cannot collide with
 * `@@unique([bedId, stayDate, isSecondOccupant])`. Returns the promoted rows so
 * the caller can audit them — a promoted partner may belong to a DIFFERENT
 * booking than the row that was removed.
 */
export async function promoteOrphanedSecondOccupants(
  db: BedAllocationLifecycleDb,
  bedNights: OrphanedBedNight[],
): Promise<BedAllocation[]> {
  const promoted: BedAllocation[] = [];
  const seen = new Set<string>();
  for (const { bedId, stayDate } of bedNights) {
    // Dedup: the same (bedId, stayDate) must never be flipped twice.
    const key = `${bedId}:${formatDateOnly(stayDate)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const partner = await db.bedAllocation.findFirst({
      where: { bedId, stayDate, isSecondOccupant: true },
    });
    if (partner && partner.isSecondOccupant) {
      const updated = await db.bedAllocation.update({
        where: { id: partner.id },
        data: { isSecondOccupant: false },
      });
      promoted.push(updated);
    }
  }
  return promoted;
}

/**
 * Batched form of {@link promoteOrphanedSecondOccupants}: ONE `findMany` over
 * every vacated bed-night plus ONE `updateMany`, instead of a `findFirst` +
 * `update` round-trip per night (#2285 review). The per-night helper above is
 * kept for the single-night board callers (a board delete/move vacates exactly
 * one bed-night); every whole-booking / whole-stay sweep uses this one, because
 * those run under the per-lodge capacity lock (the exclusive-hold toggle) or
 * under the global + per-lodge locks (the school approval), where guests ×
 * nights sequential round-trips hold the lock far longer than they need to.
 *
 * Semantics are identical to the per-night helper and deliberately re-stated
 * here rather than shared: the WHERE gate is `isSecondOccupant` only (never the
 * denormalized `bedType`, #1749), the JS re-check of `isSecondOccupant` keeps a
 * test mock whose `findMany` ignores the WHERE from fabricating a promotion, the
 * bed-night key set is deduped so no bed-night is flipped twice, and the
 * `updateMany` re-asserts `isSecondOccupant: true` so a row concurrently removed
 * or already promoted is an idempotent no-op rather than a crash. Returns the
 * promoted rows (with the flag flipped) so the caller can audit them — a
 * promoted partner may belong to a DIFFERENT booking than the row that was
 * removed. Runs on the supplied client, never opening a nested transaction.
 */
export async function promoteOrphanedSecondOccupantsBatch(
  db: BedAllocationLifecycleDb,
  bedNights: OrphanedBedNight[],
): Promise<BedAllocation[]> {
  const wanted = new Map<string, OrphanedBedNight>();
  for (const { bedId, stayDate } of bedNights) {
    const key = `${bedId}:${formatDateOnly(stayDate)}`;
    if (!wanted.has(key)) wanted.set(key, { bedId, stayDate });
  }
  if (wanted.size === 0) return [];

  const partners = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: true,
      OR: [...wanted.values()].map((night) => ({
        bedId: night.bedId,
        stayDate: night.stayDate,
      })),
    },
  });

  const byBedNight = new Map<string, BedAllocation>();
  for (const partner of partners) {
    if (!partner.isSecondOccupant) continue;
    const key = `${partner.bedId}:${formatDateOnly(partner.stayDate)}`;
    if (!wanted.has(key) || byBedNight.has(key)) continue;
    byBedNight.set(key, partner);
  }

  const targets = [...byBedNight.values()];
  if (targets.length === 0) return [];

  await db.bedAllocation.updateMany({
    where: { id: { in: targets.map((row) => row.id) }, isSecondOccupant: true },
    data: { isSecondOccupant: false },
  });

  return targets.map((row) => ({ ...row, isSecondOccupant: false }));
}

async function recordPartnerPromotionAudit(
  db: BedAllocationLifecycleDb,
  promoted: BedAllocation,
): Promise<void> {
  // Best-effort, mirroring recordBedDisplacementAudit: an audit-write failure
  // must never roll back a committed promotion. It is recorded against the
  // PROMOTED partner's own booking — which may differ from the booking whose
  // prune triggered it.
  //
  // `lodge` because the AFFECTED DOMAIN is a bed in a lodge room on a lodge
  // night, not because no member acted here (#2730). That distinction is the
  // whole of the owner's rule on #2581: category follows what the event
  // changed, never who started it. This comment used to argue the opposite —
  // "there is no acting member … so this is a 'lodge' system event rather than
  // an 'admin' action" — and the three admin-initiated writers of this SAME
  // action name took it at its word and wrote `admin`, so one action answered
  // to two permission gates and no operator could correlate the whole set. All
  // 21 admin-initiated bed-allocation writers now say `lodge` too.
  try {
    await createAuditLog(
      {
        action: "BED_ALLOCATION_PARTNER_PROMOTED",
        category: "lodge",
        entityType: "BedAllocation",
        entityId: promoted.id,
        targetId: promoted.bookingId,
        outcome: "success",
        summary:
          "Second occupant auto-promoted to primary after the shared double's primary was pruned by a lifecycle change on another booking",
        metadata: {
          issue: 1750,
          allocationId: promoted.id,
          bedId: promoted.bedId,
          stayDate: formatDateOnly(promoted.stayDate),
        },
      },
      db,
    );
  } catch (err) {
    logger.error(
      { err, promoted },
      "Failed to record partner promotion audit",
    );
  }
}

/**
 * Delete allocations matching `where`, promoting any second occupant left
 * orphaned when the sweep removes a shared double's primary (#1750). The
 * affected bed-nights are captured BEFORE the delete (a `deleteMany` returns
 * only a count) and the survivors are flipped AFTER, on the SAME client the
 * sweep runs on — reconcile often already runs inside a caller's transaction, so
 * this deliberately never opens a nested one. Delete-first/flip-after keeps the
 * flip from colliding with `@@unique([bedId, stayDate, isSecondOccupant])`.
 */
async function sweepAllocationsWithPromotion(
  db: BedAllocationLifecycleDb,
  where: Prisma.BedAllocationWhereInput,
): Promise<{ deletedCount: number; promotedCount: number }> {
  // Bed-nights whose PRIMARY this sweep will delete. Only a deleted primary can
  // orphan a partner, so the capture is scoped to isSecondOccupant=false — but
  // NOT to bedType (#1749: an AUTO primary on a real DOUBLE carries the stale
  // SINGLE default; filtering it out would strand its partner).
  const doomedPrimaries = await db.bedAllocation.findMany({
    where: { ...where, isSecondOccupant: false },
    select: { bedId: true, stayDate: true },
  });

  const deleted = await db.bedAllocation.deleteMany({ where });

  if (doomedPrimaries.length === 0) {
    return { deletedCount: deleted.count, promotedCount: 0 };
  }

  // Batched (#2285 review): a whole-booking / whole-stay sweep vacates guests ×
  // nights bed-nights, and this sweep runs under the caller's capacity lock on
  // the hold-toggle and school-approval paths — one findMany + one updateMany
  // instead of two round-trips per vacated night.
  const promoted = await promoteOrphanedSecondOccupantsBatch(db, doomedPrimaries);
  for (const row of promoted) {
    await recordPartnerPromotionAudit(db, row);
  }
  return { deletedCount: deleted.count, promotedCount: promoted.length };
}

interface ReconcileBedAllocationsForBookingInput {
  bookingId: string;
  // Retained for API stability and as pruning context for the ~45 call sites
  // that pass a booking's pre-change dates. Since #1686 the auto-placement
  // range is the booking's CURRENT range only; stale rows outside it are
  // already handled by pruneAllocationsForBooking, so previousRange no longer
  // widens the planner scan.
  previousRange?: BedAllocationLifecycleRange | null;
}

interface AutoAllocateMissingBedNightsInput {
  db: BedAllocationLifecycleDb;
  // The reconciled booking whose guests are the ONLY ones auto-placed (#1686).
  // The room/occupancy loads below stay lodge-wide across the range so the
  // planner still sees every occupied bed-night (and can displace provisional
  // occupants for a held booking, #1387/#1677), but no OTHER booking's missing
  // guest-nights are opportunistically drafted into the freed/idle beds.
  bookingId: string;
  range: BedAllocationLifecycleRange;
  // Lodge of the booking being reconciled. Auto-fill must never place a
  // guest into another lodge's bed (lodge-scoping contract); null (booking
  // missing/pre-backfill) keeps the club-wide behaviour, which is exact
  // while one lodge exists.
  lodgeId?: string | null;
}

type BookingForBedAllocation = Awaited<
  ReturnType<typeof loadBookingForBedAllocation>
>;

function isAllocatableBookingStatus(status: string): boolean {
  return (BED_ALLOCATABLE_BOOKING_STATUSES as readonly string[]).includes(status);
}

/**
 * Write-time re-check of the bookings a planner is about to write rows for
 * (#2285 review).
 *
 * Every bed-allocation planner reads state, plans in memory, then writes, and
 * the read is not serialised against the hold toggle: `runAutoBedAllocation`
 * reads the dashboard OUTSIDE its locked write transaction (#2286 gave it one;
 * before that it had no lock at all), and
 * `reconcileBedAllocationsForBooking` is called post-commit and unlocked from
 * several lifecycle callers. A hold SET (or a cancel, or a soft delete) that
 * commits between the read and the write would otherwise be silently undone:
 * the prune frees the unique keys, so `skipDuplicates` cannot save us and the
 * planner happily re-inserts rows for a booking that must own none.
 *
 * So immediately before the write, re-read the live held/status/deleted state of
 * every booking in the payload in ONE query and drop the rows of any booking
 * that is no longer allocatable — whole-lodge-held (ADR-001), soft-deleted, or
 * moved to a non-allocatable status by a concurrent cancel, which reaches here
 * through the hold's clear-direction re-plan and serialises on the DISJOINT
 * club-wide key. A booking id the re-read does not return at all is dropped: it
 * no longer exists, so its rows would fail the FK anyway.
 *
 * Structural row type, so both writers can pass their own payload shape.
 */
export async function dropAllocationRowsForUnallocatableBookings<
  TRow extends { bookingId: string },
>(
  db: BedAllocationLifecycleDb,
  rows: TRow[],
): Promise<{ rows: TRow[]; droppedBookingIds: string[] }> {
  if (rows.length === 0) return { rows, droppedBookingIds: [] };

  const bookingIds = [...new Set(rows.map((row) => row.bookingId))];
  const live = await db.booking.findMany({
    where: { id: { in: bookingIds } },
    select: {
      id: true,
      status: true,
      deletedAt: true,
      wholeLodgeHold: true,
    },
  });

  const allocatable = new Set(
    live
      .filter(
        (booking) =>
          !booking.deletedAt &&
          !booking.wholeLodgeHold &&
          isAllocatableBookingStatus(booking.status),
      )
      .map((booking) => booking.id),
  );

  const droppedBookingIds = bookingIds.filter((id) => !allocatable.has(id));
  if (droppedBookingIds.length === 0) {
    return { rows, droppedBookingIds };
  }
  return {
    rows: rows.filter((row) => allocatable.has(row.bookingId)),
    droppedBookingIds,
  };
}

/**
 * Which lodges do these rooms belong to, sorted (#2286 review M1).
 *
 * Used to decide the advisory-lock keys for an UNSCOPED reconcile, which can
 * legitimately span several lodges. Sorted so every multi-lodge acquirer takes
 * the keys in the same order and cannot deadlock against a per-lodge writer.
 */
async function resolveLodgeIdsForRooms(
  db: BedAllocationLifecycleDb,
  roomIds: string[],
): Promise<string[]> {
  const distinct = [...new Set(roomIds)];
  if (distinct.length === 0) return [];
  const rooms = await db.lodgeRoom.findMany({
    where: { id: { in: distinct } },
    select: { lodgeId: true },
  });
  // `LodgeRoom.lodgeId` is NOT NULL in the schema, but a missing value must
  // never become a lock key ("" hashes to a real key that protects nothing).
  return [
    ...new Set(rooms.map((room) => room.lodgeId).filter((id): id is string => Boolean(id))),
  ].sort();
}

function normalizeRange(
  range?: BedAllocationLifecycleRange | null,
): BedAllocationLifecycleRange | null {
  if (!range || range.checkOut <= range.checkIn) return null;
  return range;
}

async function loadBookingForBedAllocation(
  db: BedAllocationLifecycleDb,
  bookingId: string,
) {
  return db.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      deletedAt: true,
      checkIn: true,
      checkOut: true,
      lodgeId: true,
      memberId: true,
      parentBookingId: true,
      groupBookingJoin: { select: { id: true } },
      // ADR-001 bed-allocation short-circuit (#2285): a whole-lodge-held
      // booking implicitly occupies every bed, so the lifecycle must neither
      // create nor keep per-bed rows for it. Keyed on the flag, NOT the
      // status — a held booking sits in an ordinary allocatable status.
      wholeLodgeHold: true,
      guests: {
        // Owner decision D-12 (#2307): bed allocation places the people who
        // will actually sleep at the lodge, so a member guest whose consent is
        // still PENDING (or was DECLINED / EXPIRED and survived its removal
        // attempt) is not in this set. They still hold a bed against capacity
        // under D-4 — that is capacity.ts's job and is deliberately untouched.
        //
        // This list is also what `pruneAllocationsForBooking` diffs against, so
        // excluding a row here does not merely skip placing them: any
        // BedAllocation an earlier release wrote for them is swept on the next
        // reconcile. That is the intended coherence, not a side effect — a
        // guest who is not operationally present must not be occupying a bed on
        // the board either.
        where: { ...OPERATIONALLY_PRESENT_GUEST_WHERE },
        select: {
          id: true,
          bookingId: true,
          ageTier: true,
          stayStart: true,
          stayEnd: true,
          // Explicit night set (issue #713): allocations are pruned/created per
          // included night, so non-contiguous stays only hold beds on the
          // nights the guest actually stays.
          nights: { select: { stayDate: true } },
          member: {
            select: {
              familyGroupMemberships: {
                select: { familyGroupId: true },
              },
            },
          },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
}

/**
 * The dates a guest actually stays within a date range (issue #713).
 *
 * Reads the explicit `BookingGuestNight` set and NOTHING ELSE. There is no
 * envelope fallback — the docstring used to promise one and the body never had
 * it (#2628) — and adding one now would be a behaviour change, not a fix: this
 * feeds both the auto-placement demand AND `pruneAllocationsForBooking`'s diff,
 * so a guest with no night rows must contribute no nights on both sides or the
 * lifecycle would place rows it then immediately sweeps back off.
 * `getExplicitGuestBedNightKeys` is the same rule in the canonical helper
 * module; this one stays on `Date` values because its callers key Prisma
 * `stayDate` filters off them.
 */
function getGuestNightDatesInRange(
  guest: { stayStart: Date; stayEnd: Date; nights?: { stayDate: Date }[] },
  range: BedAllocationLifecycleRange
): Date[] {
  const rangeStartKey = formatDateOnly(range.checkIn);
  const rangeEndKey = formatDateOnly(range.checkOut); // exclusive
  return (guest.nights ?? [])
    .map((night) => night.stayDate)
    .filter((stayDate) => {
      const key = formatDateOnly(stayDate);
      return key >= rangeStartKey && key < rangeEndKey;
    })
    .sort((a, b) => a.getTime() - b.getTime());
}

async function pruneAllocationsForBooking(
  db: BedAllocationLifecycleDb,
  bookingId: string,
  booking: BookingForBedAllocation,
): Promise<{ deletedCount: number; promotedCount: number }> {
  if (
    !booking ||
    booking.deletedAt ||
    !isAllocatableBookingStatus(booking.status) ||
    // ADR-001 short-circuit (#2285): a whole-lodge-held booking owns NO
    // per-bed rows — the group implicitly occupies the whole lodge. Sweeping
    // here (not just skipping creation) is what makes legacy rows self-heal:
    // any reconcile that touches a held booking removes rows an older
    // lifecycle wrongly created, with no data migration needed.
    booking.wholeLodgeHold ||
    booking.guests.length === 0
  ) {
    // Whole-booking sweep (cancelled / soft-deleted / non-allocatable /
    // whole-lodge-held / no guests): cancelling the primary's booking orphans
    // a partner sitting on ANOTHER booking (sharing eligibility is
    // member-level), so promote after the sweep (#1750).
    return sweepAllocationsWithPromotion(db, { bookingId });
  }

  const guestIds = booking.guests.map((guest) => guest.id);
  const staleGuestNightClauses: Prisma.BedAllocationWhereInput[] = [
    { bookingGuestId: { notIn: guestIds } },
  ];

  for (const guest of booking.guests) {
    const nightDates = guest.nights?.map((night) => night.stayDate) ?? [];
      // Prune any allocation on a night the guest no longer stays — this covers
      // gaps in a non-contiguous stay and nights switched off in the grid
      // (issue #713), not just the range edges.
      staleGuestNightClauses.push({
        bookingGuestId: guest.id,
        stayDate: { notIn: nightDates },
      });
  }

  // Stale guest-night sweep (date change / night dropped / guest removed):
  // dropping a night on which the guest was a shared double's primary orphans a
  // partner from another booking, so promote after the sweep (#1750).
  return sweepAllocationsWithPromotion(db, {
    bookingId,
    OR: staleGuestNightClauses,
  });
}

/**
 * Per-lodge auto-allocation switch (lodge-scoping contract): a lodge's own
 * settings row (id = lodgeId) wins; otherwise the legacy "default" row
 * applies when it is unlinked or soft-linked to this lodge; missing rows
 * default to enabled. Exported for the admin settings surface.
 */
export async function resolveAutoAllocationEnabled(
  db: {
    bedAllocationSettings: {
      findUnique: (args: {
        where: { id: string };
      }) => Promise<{
        id: string;
        autoAllocationEnabled: boolean;
        allocationPriorityOrder: unknown;
        lodgeId?: string | null;
      } | null>;
    };
  },
  lodgeId?: string | null,
): Promise<boolean> {
  return (await resolveEffectiveBedAllocationSettings(db, lodgeId))
    .autoAllocationEnabled;
}

type PartyBooking = Parameters<typeof splitBookingParties>[0][number];

/**
 * Which loaded bookings are one party (`INV-CAP-009`, ALP-1354). Built from the
 * planner's own rows, so a cancelled, deleted or other-lodge half, or an adult who
 * has not consented, covers nobody.
 *
 * A booking that only has beds in the wider load envelope is not among those rows.
 * Its adults cover no night being placed, but it is still somebody's other half:
 * without its party, a child displaced from their bed could not move into its room.
 */
function partiesForPlacement(
  bookings: readonly PartyBooking[],
  existingAllocations: ReadonlyArray<{
    booking: (Omit<PartyBooking, "guests"> & { status: string }) | null;
  }>,
) {
  const loadedIds = new Set(bookings.map((booking) => booking.id));
  const envelopeOnly = new Map(
    existingAllocations.flatMap(({ booking }) =>
      booking &&
      !loadedIds.has(booking.id) &&
      isAllocatableBookingStatus(booking.status)
        ? [[booking.id, { ...booking, guests: [] }] as const]
        : [],
    ),
  );
  return splitBookingParties([...bookings, ...envelopeOnly.values()]);
}

async function autoAllocateMissingBedNights({
  db,
  bookingId,
  range,
  lodgeId,
}: AutoAllocateMissingBedNightsInput): Promise<number> {
  const settings = await resolveEffectiveBedAllocationSettings(db, lodgeId);
  if (!settings.autoAllocationEnabled) {
    return 0;
  }

  const [rooms, bookings] = await Promise.all([
    db.lodgeRoom.findMany({
      where: lodgeId ? lodgeNullTolerantScope(lodgeId) : undefined,
      include: { beds: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }, { id: "asc" }],
    }),
    db.booking.findMany({
      where: {
        deletedAt: null,
        status: { in: [...BED_ALLOCATABLE_BOOKING_STATUSES] },
        checkIn: { lt: range.checkOut },
        checkOut: { gt: range.checkIn },
        // DELIBERATELY NOT consent-filtered, unlike the guest select below
        // (owner decision D-12, #2307). This `some` decides which bookings the
        // planner LOADS — the set it widens its load envelope from (#1677) and
        // sees existing occupancy against (#1387) — not who it places. Narrowing
        // it would make the planner blind to a neighbouring booking whose only
        // overlapping guest happens to be unconsented, and that booking's
        // already-written BedAllocation rows would still be occupying beds. Only
        // the reconciled booking's guests are ever placed, and that list IS
        // filtered, so nothing here can draft a bed for an absent guest.
        guests: {
          some: {
            stayStart: { lt: range.checkOut },
            stayEnd: { gt: range.checkIn },
          },
        },
        ...(lodgeId ? lodgeNullTolerantScope(lodgeId) : {}),
      },
      select: {
        id: true,
        createdAt: true,
        lodgeId: true,
        requestedRoomId: true,
        // ALP-1354: which other loaded booking is this one's split half.
        memberId: true,
        parentBookingId: true,
        groupBookingJoin: { select: { id: true } },
        // #1677 envelope widening: the overlapping bookings' own stay windows
        // widen the loads below so the planner sees WHOLE stays.
        checkIn: true,
        checkOut: true,
        // #1387: classify each booking Held vs Provisional so the planner can
        // give capacity-holding bookings first claim on beds. The request
        // `type` marks SCHOOL groups (#1768) — adults together, students
        // separate — including a SCHOOL request's pre-approval held booking.
        status: true,
        originBookingRequest: { select: { id: true, type: true } },
        heldForBookingRequest: { select: { type: true } },
        adminCapacityHoldAt: true,
        // ADR-001 short-circuit (#2285): a whole-lodge-held booking is never
        // auto-placed (deep guard in the planner-bookings filter below).
        wholeLodgeHold: true,
        // Whole-stay planning (issue #1677): load every guest of an
        // overlapping booking, not just the reconcile-range slice — guest
        // stays sit inside the booking envelope, which is inside the widened
        // load envelope by construction.
        guests: {
          // D-12 (#2307): the planner never drafts a bed for a guest who is not
          // operationally present. A booking whose only overlapping guests are
          // unconsented therefore yields an empty guest list and is dropped from
          // `plannerBookings` below, exactly as a booking with nothing left to
          // place already is.
          where: { ...OPERATIONALLY_PRESENT_GUEST_WHERE },
          select: {
            id: true,
            bookingId: true,
            ageTier: true,
            stayStart: true,
            stayEnd: true,
            nights: { select: { stayDate: true } },
            member: {
              select: {
                familyGroupMemberships: {
                  select: { familyGroupId: true },
                },
              },
            },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  ]);

  // Envelope widening (issue #1677): clip loads to [min(checkIn), max(checkOut)]
  // of the bookings overlapping the reconcile range, union the range itself.
  // The planner then plans whole stays instead of range slices, while the
  // planner bookings SET stays restricted to bookings overlapping the original
  // range (no cascade to neighbours-of-neighbours).
  let envelopeCheckIn = range.checkIn;
  let envelopeCheckOut = range.checkOut;
  for (const booking of bookings) {
    if (booking.checkIn && booking.checkIn < envelopeCheckIn) {
      envelopeCheckIn = booking.checkIn;
    }
    if (booking.checkOut && booking.checkOut > envelopeCheckOut) {
      envelopeCheckOut = booking.checkOut;
    }
  }
  const envelope: BedAllocationLifecycleRange = {
    checkIn: envelopeCheckIn,
    checkOut: envelopeCheckOut,
  };

  // DELIBERATELY NOT CONSENT-FILTERED (owner decision D-12, #2307).
  //
  // This reads the BedAllocation rows that already exist, to learn which beds
  // are occupied and which guest-nights are already placed. It is an occupancy
  // view of the world as written, not a list of who should be placed. Filtering
  // it on consent would corrupt that view in two ways: a bed still holding an
  // unconsented guest's row would look free and the planner would double-book
  // it, and `allocatedGuestNights` below would forget that guest-night was
  // already written and draft a duplicate. The exclusion belongs on the two
  // guest SELECTS above, which decide who gets placed; the sweep in
  // `pruneAllocationsForBooking` is what removes a stale row, not this query.
  const existingAllocations = await db.bedAllocation.findMany({
    where: {
      stayDate: {
        gte: envelope.checkIn,
        lt: envelope.checkOut,
      },
      ...(lodgeId ? { room: lodgeNullTolerantScope(lodgeId) } : {}),
    },
    // Determinism (#2656). The planner is pure and deterministic for a given
    // input, so its input must be deterministic too: without an ORDER BY,
    // PostgreSQL may return the two rows of a shared DOUBLE — or any two rows —
    // in either order between runs, and seeding order reaches per-booking row
    // iteration and bed-stability preferences.
    //
    // `(bedId, stayDate)` is NOT unique, and that is this issue's whole premise:
    // a shared DOUBLE puts TWO rows on one bed-night. So `id` is not a formal
    // tie-break here — it is the real discriminator, in exactly the case this
    // ordering was added for. `(bookingGuestId, stayDate)` IS unique, so the
    // three columns together are a total order over the result set.
    orderBy: [{ stayDate: "asc" }, { bedId: "asc" }, { id: "asc" }],
    select: {
      bedId: true,
      bookingId: true,
      bookingGuestId: true,
      roomId: true,
      stayDate: true,
      // #1387: an admin-approved allocation (#776 lock) is never displaced —
      // and (#1677) one approved night pins its whole booking.
      approvedAt: true,
      // #1387: classify each occupied bed-night Held vs Provisional so the
      // planner never displaces a capacity-holding occupant. createdAt orders
      // newest-first eviction and checkIn/checkOut flag stays that extend past
      // the envelope as non-displaceable (#1677).
      booking: {
        select: {
          id: true,
          memberId: true,
          parentBookingId: true,
          groupBookingJoin: { select: { id: true } },
          status: true,
          createdAt: true,
          checkIn: true,
          checkOut: true,
          lodgeId: true,
          requestedRoomId: true,
          originBookingRequest: { select: { id: true, type: true } },
          heldForBookingRequest: { select: { type: true } },
          adminCapacityHoldAt: true,
        },
      },
      bookingGuest: {
        select: {
          ageTier: true,
          member: {
            select: {
              familyGroupMemberships: {
                select: { familyGroupId: true },
              },
            },
          },
        },
      },
    },
  });

  const allocatedGuestNights = new Set(
    existingAllocations.map(
      (allocation) =>
        `${allocation.bookingGuestId}:${formatDateOnly(allocation.stayDate)}`,
    ),
  );

  const parties = partiesForPlacement(bookings, existingAllocations);

  const plannerBookings: BedAllocationBooking[] = bookings
    // #1686: only the reconciled booking's guests are auto-placed. Other
    // overlapping bookings were loaded above so the planner can widen the load
    // envelope (#1677) and see/displace their occupancy (#1387), but their own
    // missing guest-nights are never opportunistically drafted here — lodge-
    // wide re-planning belongs exclusively to the explicit board action.
    //
    // ADR-001 short-circuit (#2285), deep guard: a whole-lodge-held booking is
    // NEVER auto-placed, even if a caller reaches this planner with a held
    // bookingId directly. reconcileBedAllocationsForBooking already skips the
    // planner for held bookings; this keeps the invariant local to the code
    // that writes BedAllocation rows. The board planner applies the same
    // exclusion (bed-allocation-board.ts heldSpans / unallocatedGuestNights).
    .filter((booking) => booking.id === bookingId && !booking.wholeLodgeHold)
    .map((booking): BedAllocationBooking | null => {
      const guests: BedAllocationBooking["guests"] = [];

      for (const guest of booking.guests) {
        // Allocate only the nights the guest actually stays (issue #713):
        // a non-contiguous stay gets beds on its included nights, not the
        // whole envelope. The widened load envelope (#1677) exposes the
        // guest's WHOLE stay so the planner can keep it in one room.
        for (const stayDate of getGuestNightDatesInRange(guest, envelope)) {
          const stayDateKey = formatDateOnly(stayDate);
          if (allocatedGuestNights.has(`${guest.id}:${stayDateKey}`)) {
            continue;
          }

          guests.push({
            id: guest.id,
            bookingId: booking.id,
            ageTier: guest.ageTier,
            stayStart: stayDate,
            stayEnd: addDaysDateOnly(stayDate, 1),
            nights: [stayDate],
            familyGroupIds:
              guest.member?.familyGroupMemberships.map(
                (membership) => membership.familyGroupId,
              ) ?? [],
          });
        }
      }

      return guests.length
        ? {
            id: booking.id,
            createdAt: booking.createdAt,
            lodgeId: booking.lodgeId,
            requestedRoomId: booking.requestedRoomId,
            holdsCapacity: bookingHoldsCapacity({
              status: booking.status,
              isRequestConverted: Boolean(booking.originBookingRequest),
              hasAdminCapacityHold: Boolean(booking.adminCapacityHoldAt),
            }),
            // SCHOOL request bookings (#1768): adults room together,
            // students separately.
            isSchoolGroup: isSchoolGroupBooking(booking),
            partyId: parties.get(booking.id)?.partyId,
            partyAdultNights: parties.get(booking.id)?.adultNights,
            guests,
          }
        : null;
    })
    .filter((booking): booking is BedAllocationBooking => Boolean(booking));

  if (plannerBookings.length === 0) {
    return 0;
  }

  const plannerRooms = rooms.map((room) => ({
    id: room.id,
    name: room.name,
    sortOrder: room.sortOrder,
    active: room.active,
    lodgeId: room.lodgeId,
    beds: room.beds.map((bed) => ({
      id: bed.id,
      roomId: bed.roomId,
      name: bed.name,
      sortOrder: bed.sortOrder,
      active: bed.active,
    })),
  })) satisfies BedAllocationRoom[];

  // Which lodge is each planned room in? Only the write-time whole-lodge-hold
  // re-filter (#2317) needs this, and only on a CLUB-WIDE reconcile — a scoped
  // one already knows its lodge. Built from the rooms already loaded, so it
  // costs no extra query either way.
  const roomLodgeIdById = new Map<string, string>(
    rooms.flatMap((room) => (room.lodgeId ? [[room.id, room.lodgeId]] : [])),
  );

  // Custodian bed holds (#2286): a bed held for a season by a hut-leader
  // assignment has no Booking and no BedAllocation row, so it is invisible to
  // `existingAllocations` above. Feed it to the planner as #1768 "unknown
  // occupant" rows — blocking, NEVER evictable (so a displacement can never
  // move a booking onto it either) and conservative for room mix.
  //
  // Exclusive whole-lodge holds (#2317) are loaded on the same envelope for the
  // same reason: a held group implicitly occupies every bed of its lodge for
  // its nights (ADR-001) and owns no `BedAllocation` row anywhere (#2285), so
  // it too is invisible to `existingAllocations`. Its own query, not a filter
  // over `bookings` above: that load is restricted to bed-allocatable statuses
  // AND to bookings with a guest overlapping the range, and a hold's blocking
  // power depends on neither — it is the capacity engine's population or
  // nothing (see exclusive-hold-occupancy.ts).
  const [custodianHolds, blockingWholeLodgeHolds] = await Promise.all([
    findCustodianBedHolds({
      // Club-wide when the reconcile is unscoped, matching every other load here.
      lodgeId: lodgeId ?? undefined,
      from: envelope.checkIn,
      toExclusive: envelope.checkOut,
      db,
    }),
    findBlockingWholeLodgeHolds({
      lodgeId: lodgeId ?? undefined,
      from: envelope.checkIn,
      toExclusive: envelope.checkOut,
      db,
    }),
  ]);
  const envelopeNights = eachDateOnlyInRange(
    envelope.checkIn,
    envelope.checkOut,
  );

  const plan = buildFirstFitBedAllocationPlan({
    enabled: true,
    // #1387: capacity-holding bookings get first claim; a blocking provisional
    // allocation is moved aside or unallocated so a held booking always gets a
    // bed the availability math already admitted it to.
    prioritizeCapacityHolding: true,
    // #2656: the planner is pure, so it cannot log or breadcrumb a bookkeeping
    // divergence itself. The hard assertion stays test-only; in production a
    // live lodge hitting one becomes visible here instead of silent.
    onInvariantViolation: (message) =>
      reportBedAllocationInvariantViolation(message, {
        bookingId,
        lodgeId: lodgeId ?? null,
        source: "reconcileBedAllocationsForBooking",
      }),
    allocationPriorityOrder: settings.allocationPriorityOrder,
    rooms: plannerRooms,
    bookings: plannerBookings,
    occupiedBedNights: [
      ...custodianOccupiedBedNightsForPlanner(custodianHolds, envelopeNights),
      // #2317 (owner decision option (a)): every active bed of a held lodge, on
      // every held night, as unattributed non-displaceable occupancy. The held
      // booking itself is never planned (the #2285 short-circuit above), so
      // this only ever stops ANOTHER booking's guests from being auto-placed
      // onto beds the held group is physically using — those guest-nights come
      // back as NO_BED_AVAILABLE for the officer instead.
      // #2698 (INV-CAP-038): the SAME hold set the custodian expansion above
      // was built from, so the hold's represented beds exclude the bed-nights a
      // custodian holds and no bed-night is claimed twice.
      ...wholeLodgeHoldOccupiedBedNightsForPlanner(
        blockingWholeLodgeHolds,
        rooms,
        envelopeNights,
        custodianHolds,
      ),
      ...existingAllocations.map((allocation) => ({
        bedId: allocation.bedId,
        bookingId: allocation.bookingId,
        partyId: parties.get(allocation.bookingId)?.partyId,
        bookingGuestId: allocation.bookingGuestId,
        roomId: allocation.roomId,
        stayDate: allocation.stayDate,
        ageTier: allocation.bookingGuest.ageTier,
        familyGroupIds:
          allocation.bookingGuest.member?.familyGroupMemberships.map(
            (membership) => membership.familyGroupId,
          ) ?? [],
        bookingRequestedRoomId:
          allocation.booking?.requestedRoomId ?? null,
        bookingIsSchoolGroup: isSchoolGroupBooking(allocation.booking),
        approvedAt: allocation.approvedAt,
        // #1677: newest provisional bookings are evicted first when a held
        // booking needs a whole room.
        bookingCreatedAt: allocation.booking?.createdAt ?? null,
        // #1677: a stay extending past the loaded envelope is only partially
        // visible, so a whole-stay move is impossible — treat it as
        // non-displaceable (mirrors the holdsCapacity-undefined default).
        stayExtendsBeyondWindow: Boolean(
          allocation.booking &&
            ((allocation.booking.checkIn &&
              allocation.booking.checkIn < envelope.checkIn) ||
              (allocation.booking.checkOut &&
                allocation.booking.checkOut > envelope.checkOut)),
        ),
        holdsCapacity: allocation.booking
          ? bookingHoldsCapacity({
              status: allocation.booking.status,
              isRequestConverted: Boolean(
                allocation.booking.originBookingRequest,
              ),
              hasAdminCapacityHold: Boolean(
                allocation.booking.adminCapacityHoldAt,
              ),
            })
          : false,
      })),
    ],
  });

  if (plan.allocations.length === 0) {
    return 0;
  }

  const createManyArgs = {
    data: plan.allocations.map((allocation) => ({
      bookingId: allocation.bookingId,
      bookingGuestId: allocation.bookingGuestId,
      roomId: allocation.roomId,
      bedId: allocation.bedId,
      stayDate: new Date(`${allocation.stayDate}T00:00:00.000Z`),
      source: allocation.source,
    })),
    skipDuplicates: true,
  };

  const displacements = plan.displacements ?? [];

  /**
   * Which of the planned displacements are still JUSTIFIED by the re-checked
   * payload (#2317 review)?
   *
   * A displacement exists for exactly one reason: it frees the bed-night
   * `(fromBedId, stayDate)` so a capacity-holding booking can take it. The
   * write-time re-filters drop payload rows at ROW granularity — a whole-lodge
   * hold covering part of a stay is the normal case — so a plan can arrive here
   * with the displacement still in the list and the row it was clearing the way
   * for already gone. Applying it then destroys an existing (possibly
   * hand-placed) allocation in exchange for nothing, and writes a
   * `provisional_displaced` audit entry for a claim that never happened.
   *
   * The unit is the DISPLACED BOOKING, not the individual row: #1677 relocates
   * or unallocates a provisional stay whole and never night-splits it, so its
   * displacement set is all-or-nothing here too. A booking's set survives when
   * ANY bed-night its eviction freed is claimed by a surviving payload row.
   */
  const justifiedDisplacements = (
    data: typeof createManyArgs.data,
  ): BedAllocationDisplacement[] => {
    if (displacements.length === 0) return [];
    const claimed = new Set(
      data.map((row) => `${row.bedId}:${formatDateOnly(row.stayDate)}`),
    );
    const justifiedBookingIds = new Set(
      displacements
        .filter((displacement) =>
          claimed.has(`${displacement.fromBedId}:${displacement.stayDate}`),
        )
        .map((displacement) => displacement.bookingId),
    );
    return displacements.filter((displacement) =>
      justifiedBookingIds.has(displacement.bookingId),
    );
  };

  // Write-time re-check (#2285 review): the planner's booking read happened
  // several queries ago and this reconcile is often called post-commit and
  // unlocked, so a hold SET / cancel / soft delete may have landed in between.
  // Re-read the payload's bookings and drop any that are no longer allocatable
  // rather than re-inserting rows a concurrent prune just removed.
  const recheckPayload = async (client: BedAllocationLifecycleDb) => {
    const { rows, droppedBookingIds } =
      await dropAllocationRowsForUnallocatableBookings(
        client,
        createManyArgs.data,
      );
    if (droppedBookingIds.length > 0) {
      logger.info(
        { bookingId, droppedBookingIds },
        "Bed allocation write-time re-check dropped rows for bookings that became unallocatable (held/cancelled/deleted) after planning",
      );
    }
    // Custodian re-filter (#2286 review M1). Feeding the holds to the planner
    // above is NOT enough on its own: that read happened several queries
    // earlier, and this reconcile is routinely called post-commit and unlocked,
    // so a hold created between the plan and the write would be silently
    // written over — no unique index and no database constraint stands behind
    // the custodian exclusion (owner decision, option (a)). Re-read the holds
    // HERE, on the SAME client that is about to write, and drop any row that
    // would land on one. Mirrors runAutoBedAllocation's re-filter exactly.
    // `custodian-write-path-contract.test.ts` reads this call as the evidence
    // that the custodian re-filter is still wired in — whitespace-insensitively,
    // so this may be reformatted freely.
    const offCustodianHolds = await dropRowsOnCustodianHeldBedNights(
      client,
      rows,
      { lodgeId: lodgeId ?? undefined, bookingId },
    );
    // Whole-lodge-hold re-filter (#2317), the same shape and the same reason —
    // see dropRowsOnWholeLodgeHeldNights.
    return dropRowsOnWholeLodgeHeldNights(client, offCustodianHolds, {
      lodgeId: lodgeId ?? undefined,
      bookingId,
      roomLodgeIdById,
    });
  };

  // Common case (no displacement): a plain createMany, unchanged apart from the
  // re-checked payload.
  if (displacements.length === 0) {
    const rechecked = await recheckPayload(db);
    if (rechecked.length === 0) return 0;
    // Nothing was freed on this path, so any occupied target bed-night is a
    // straight disagreement with the plan — refuse the row rather than letting
    // `skipDuplicates` swallow it or (beside a second occupant) let it through
    // (#2656).
    const data = await dropRowsOnOccupiedBedNights(db, rechecked, { bookingId });
    if (data.length === 0) return 0;
    const created = await db.bedAllocation.createMany({
      ...createManyArgs,
      data,
    });
    return created.count;
  }

  // Apply the provisional MOVEs/UNALLOCATEs BEFORE creating the new capacity-
  // holding allocations, so the freed beds are available and no transient
  // @@unique([bedId, stayDate]) conflict occurs (issue #1387). updateMany/
  // deleteMany (not update/delete) make a row that was concurrently pruned an
  // idempotent no-op (count 0) rather than a P2025 crash.
  const applyPlan = async (
    client: BedAllocationLifecycleDb,
    lockLodgeIds: string[],
  ) => {
    // Locks FIRST, in sorted order (#2286 review M1). The custodian exclusion
    // has no database constraint behind it, so the re-check read below and the
    // write must sit inside the same per-lodge advisory lock the hold writer
    // takes. Sorted acquisition is the codebase's multi-lodge pattern, so a
    // club-wide reconcile can never deadlock against the per-lodge
    // transactions taking the same keys one at a time; pg advisory locks are
    // re-entrant within a session, so re-taking one an outer caller already
    // holds is a no-op.
    for (const lockLodgeId of lockLodgeIds) {
      await acquireLodgeCapacityLock(client, lockLodgeId);
    }
    // Re-check on the transaction client: if the booking we are planning
    // for became held/cancelled/deleted since the read, we must not displace
    // anyone else's provisional rows on its behalf either.
    const data = await recheckPayload(client);
    if (data.length === 0) {
      return { count: 0, applied: false, appliedDisplacements: [] };
    }

    // Never write onto a bed-night that is still occupied — see
    // dropRowsOnOccupiedBedNights.
    //
    // This runs BEFORE the displacements are applied (#2669 review F1), not
    // after. It can afford to, because its exclusion set is asserted in JS
    // against the SOURCE bed of each planned displacement rather than read out
    // of the database, so a bed this plan is about to free already reads as
    // free here. Running it afterwards meant an emptied payload left the
    // displacements committed and audited: a provisional booking evicted, and
    // an audit saying its bed was returned "so a capacity-holding booking could
    // claim it", for an allocation that was then never written.
    //
    // The exclusion set is the FULL planned list rather than the justified
    // subset, which is not yet known — and that is sound in the only direction
    // that matters. A displacement is dropped as unjustified precisely when NO
    // surviving payload row claims a bed-night its booking frees, so forgiving
    // its occupant here can never admit a row onto a bed that stays occupied.
    const writable = await dropRowsOnOccupiedBedNights(client, data, {
      bookingId,
      // Keyed by the SOURCE bed, so a MOVE's destination is never forgiven —
      // see the parameter's docblock. `fromBedId` is the planner's view; where
      // the database disagreed, the row simply is not excluded and its
      // bed-night reads as taken, which is the conservative direction.
      vacatedOccupantSlots: new Set(
        displacements.map(
          (displacement) =>
            `${displacement.fromBedId}:${displacement.bookingGuestId}:${displacement.stayDate}`,
        ),
      ),
    });
    if (writable.length === 0) {
      // Nothing will be written, so nothing may be displaced for it.
      return { count: 0, applied: false, appliedDisplacements: [] };
    }

    // Only the displacements the re-checked payload still needs (see
    // `justifiedDisplacements`). A row dropped by a write-time re-filter — the
    // unallocatable-booking re-check, either hold re-filter, or the occupancy
    // filter above — takes its displacement down with it rather than leaving a
    // provisional booking evicted for a bed nobody ends up in.
    const applicable = justifiedDisplacements(writable);
    if (applicable.length < displacements.length) {
      logger.info(
        {
          bookingId,
          plannedDisplacements: displacements.length,
          appliedDisplacements: applicable.length,
        },
        "Bed allocation write-time re-check dropped displacements whose freed bed-nights are no longer claimed by the payload",
      );
    }

    // The rows the displacements are about to move or delete, read BEFORE the
    // write (#2656): `updateMany`/`deleteMany` return only a count, and the
    // shared-double repairs below need to know which of the two occupant slots
    // each row held. Keyed by guest-night, which is unique
    // (@@unique([bookingGuestId, stayDate])).
    const displacedRows =
      applicable.length === 0
        ? []
        : await client.bedAllocation.findMany({
            where: {
              OR: applicable.map((displacement) => ({
                bookingGuestId: displacement.bookingGuestId,
                stayDate: new Date(`${displacement.stayDate}T00:00:00.000Z`),
              })),
            },
            select: {
              bookingGuestId: true,
              stayDate: true,
              bedId: true,
              isSecondOccupant: true,
            },
          });
    const displacedByGuestNight = new Map(
      displacedRows.map((row) => [
        `${row.bookingGuestId}:${formatDateOnly(row.stayDate)}`,
        row,
      ]),
    );
    // Bed-nights this apply strips of their PRIMARY occupant. Only a departing
    // primary can strand a partner (#1750), so a departing second occupant
    // contributes nothing here.
    const vacatedPrimaryBedNights: OrphanedBedNight[] = [];

    for (const displacement of applicable) {
      const stayDate = new Date(`${displacement.stayDate}T00:00:00.000Z`);
      const where = {
        bookingGuestId: displacement.bookingGuestId,
        stayDate,
      };
      const previous = displacedByGuestNight.get(
        `${displacement.bookingGuestId}:${displacement.stayDate}`,
      );
      if (
        displacement.type === "MOVE" &&
        displacement.toBedId &&
        displacement.toRoomId
      ) {
        await client.bedAllocation.updateMany({
          where,
          data: {
            bedId: displacement.toBedId,
            roomId: displacement.toRoomId,
            // A MOVE destination was free in the database at plan start and no
            // other row in this plan may target it, so the moved row arrives
            // ALONE — it must be the primary there. Without this, relocating
            // the second occupant of a shared double would plant a fresh
            // orphaned `isSecondOccupant=true` row on the destination and
            // dead-end that bed-night behind the `resolveSecondOccupant` orphan
            // guard (#2656). A no-op for a row that was already primary.
            //
            // The denormalized `bedType` is deliberately NOT rewritten here: it
            // is only ever read by the non-DOUBLE partial unique index, whose
            // stale values err toward under-occupancy, and manual placement
            // reads the LIVE `LodgeBed.bedType` instead (#1749).
            isSecondOccupant: false,
          },
        });
        if (previous && !previous.isSecondOccupant) {
          if (previous.bedId !== displacement.toBedId) {
            vacatedPrimaryBedNights.push({ bedId: previous.bedId, stayDate });
          }
        }
      } else {
        await client.bedAllocation.deleteMany({ where });
        if (previous && !previous.isSecondOccupant) {
          vacatedPrimaryBedNights.push({ bedId: previous.bedId, stayDate });
        }
      }
    }

    // Promote the survivor on every shared double this apply just took the
    // primary off (#2656 / #1750 invariant). Every other removal path already
    // does this; the displacement apply path was the one that did not, so it
    // could leave the orphaned `isSecondOccupant=true` row that
    // `docs/DOMAIN_INVARIANTS.md` says is never left behind. Runs after the
    // removals, so the flip to `isSecondOccupant=false` cannot collide with
    // @@unique([bedId, stayDate, isSecondOccupant]), and on the same client so
    // it commits or rolls back with them.
    const promotedPartners = await promoteOrphanedSecondOccupantsBatch(
      client,
      vacatedPrimaryBedNights,
    );
    for (const partner of promotedPartners) {
      await recordPartnerPromotionAudit(client, partner);
    }

    const created = await client.bedAllocation.createMany({
      ...createManyArgs,
      data: writable,
    });
    return {
      count: created.count,
      applied: true,
      appliedDisplacements: applicable,
    };
  };

  // Apply atomically: a failed createMany after an UNALLOCATE must never
  // permanently drop the provisional row. If the caller already runs us inside
  // a transaction (db is a TransactionClient with no `$transaction`), apply
  // inline on that client; otherwise open our own transaction.
  const transactionalDb = db as typeof prisma;
  const canOpenTransaction = typeof transactionalDb.$transaction === "function";

  let created: {
    count: number;
    applied: boolean;
    appliedDisplacements: BedAllocationDisplacement[];
  };
  if (canOpenTransaction) {
    // Which lodges does this write touch? A scoped reconcile locks exactly its
    // lodge; an unscoped (pre-backfill / club-wide) one locks every lodge whose
    // rooms the payload targets, sorted. Resolved BEFORE the transaction opens
    // so the lock is the transaction's first statement.
    const lockLodgeIds = lodgeId
      ? [lodgeId]
      : await resolveLodgeIdsForRooms(
          db,
          plan.allocations.map((allocation) => allocation.roomId),
        );
    created = await transactionalDb.$transaction((tx) =>
      applyPlan(tx, lockLodgeIds),
    );
  } else {
    // Already inside the caller's transaction: it owns the lock discipline (and
    // may already hold this lodge's key), so re-acquiring here could only add a
    // second key to a transaction whose ordering we do not control. The
    // custodian re-filter still runs on that client, immediately before the
    // write.
    created = await applyPlan(db, []);
  }

  // Audit trail: record each displacement on the displaced PROVISIONAL booking
  // AFTER the plan is applied (post-commit when we own the transaction) so an
  // audit-write failure can never roll back a committed displacement, and every
  // committed displacement always attempts its audit. Best-effort (swallowed).
  // Skipped entirely when the write-time re-check abandoned the plan (#2285
  // review), and narrowed to the displacements that were actually applied
  // (#2317 review): a displacement whose freed bed-night the payload no longer
  // claims never happened, so it must never be audited as though it had.
  for (const displacement of created.appliedDisplacements) {
    await recordBedDisplacementAudit(db, displacement);
  }

  return created.count;
}

/**
 * Place the other half of a split booking when it has a minor's night without a
 * bed (ALP-1354). The adult covering that night may be in the booking just placed:
 * the member's half is placed before the non-member's half is created, and either
 * half's nights can change later without the other being reconciled.
 *
 * One pass, never recursive, and only at the SAME lodge: that lodge's key is the
 * one the caller already holds. It leaves out a half whose review is undecided or
 * turned down while it holds no beds, which must not gain any until an officer
 * approves it (ALP-1276). The status, deleted and whole-lodge-hold filters only
 * save a load: `autoAllocateMissingBedNights` applies the same three itself.
 */
async function placeLinkedHalvesMissingMinorBeds(
  db: BedAllocationLifecycleDb,
  booking: NonNullable<BookingForBedAllocation>,
): Promise<number> {
  if (!booking.lodgeId) return 0;
  const candidates = await db.booking.findMany({
    where: {
      ...sameOwnerSplitSiblingWhere(booking),
      deletedAt: null,
      wholeLodgeHold: false,
      status: { in: [...BED_ALLOCATABLE_BOOKING_STATUSES] },
      lodgeId: booking.lodgeId,
    },
    select: {
      id: true,
      memberId: true,
      parentBookingId: true,
      groupBookingJoin: { select: { id: true } },
      checkIn: true,
      checkOut: true,
      status: true,
      requiresAdminReview: true,
      adminReviewStatus: true,
      adminCapacityHoldAt: true,
      originBookingRequest: { select: { id: true } },
      guests: {
        where: { ...OPERATIONALLY_PRESENT_GUEST_WHERE },
        select: {
          ageTier: true,
          stayStart: true,
          stayEnd: true,
          nights: { select: { stayDate: true } },
          bedAllocations: { select: { stayDate: true } },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const parties = splitBookingParties([booking, ...candidates]);

  let createdCount = 0;
  for (const half of candidates) {
    if (parties.get(half.id)?.partyId !== parties.get(booking.id)?.partyId) {
      continue;
    }
    const reviewUnapproved =
      half.requiresAdminReview &&
      half.adminReviewStatus !== AdminReviewStatus.APPROVED;
    if (
      reviewUnapproved &&
      !bookingHoldsCapacity({
        status: half.status,
        isRequestConverted: Boolean(half.originBookingRequest),
        hasAdminCapacityHold: Boolean(half.adminCapacityHoldAt),
      })
    ) {
      continue;
    }
    const hasMinorWithoutBed = half.guests.some((guest) => {
      if (isAdultAgeTier(guest.ageTier)) return false;
      const placed = new Set(
        guest.bedAllocations.map((row) => formatDateOnly(row.stayDate)),
      );
      return guest.nights.some(
        (night) => !placed.has(formatDateOnly(night.stayDate)),
      );
    });
    const range = normalizeRange({
      checkIn: half.checkIn,
      checkOut: half.checkOut,
    });
    if (!hasMinorWithoutBed || !range) continue;
    createdCount += await autoAllocateMissingBedNights({
      db,
      bookingId: half.id,
      range,
      lodgeId: booking.lodgeId,
    });
  }
  return createdCount;
}

async function recordBedDisplacementAudit(
  db: BedAllocationLifecycleDb,
  displacement: BedAllocationDisplacement,
): Promise<void> {
  const summary =
    displacement.type === "MOVE"
      ? `Auto-allocation moved this provisional booking's bed on ${displacement.stayDate} to another bed so a capacity-holding booking could claim it (issue #1387).`
      : `Auto-allocation returned this provisional booking's bed on ${displacement.stayDate} to the awaiting-allocation queue so a capacity-holding booking could claim it (issue #1387).`;

  try {
    await createAuditLog(
      {
        action: "bed_allocation.provisional_displaced",
        category: "lodge",
        entityType: "Booking",
        entityId: displacement.bookingId,
        targetId: displacement.bookingId,
        outcome: "success",
        summary,
        metadata: {
          issue: 1387,
          displacementType: displacement.type,
          stayDate: displacement.stayDate,
          displacedBookingId: displacement.bookingId,
          displacedBookingGuestId: displacement.bookingGuestId,
          fromBedId: displacement.fromBedId,
          toBedId: displacement.toBedId ?? null,
          displacedByBookingId: displacement.displacedByBookingId,
        },
      },
      db,
    );
  } catch (err) {
    logger.error(
      { err, displacement },
      "Failed to record bed displacement audit",
    );
  }
}

/**
 * Internal reconciliation entrypoint for callers that already hold the global
 * booking lock followed by this booking's lodge-capacity lock.
 */
export async function reconcileBedAllocationsForBookingWithLodgeLockHeld({
  bookingId,
  db,
}: ReconcileBedAllocationsForBookingInput & {
  db: BedAllocationLifecycleDb;
}): Promise<BedAllocationLifecycleResult> {
  await assertGlobalLockHeld(db, "reconcileBedAllocationsForBookingWithLodgeLockHeld");
  const lockKey = await db.booking.findUnique({ where: { id: bookingId }, select: { lodgeId: true } });
  if (lockKey) await assertLodgeCapacityLockHeld(db, lockKey.lodgeId, "reconcileBedAllocationsForBookingWithLodgeLockHeld");

  const enabled = await isEffectiveModuleEnabled("bedAllocation", db);

  if (!enabled) {
    return { enabled: false, deletedCount: 0, createdCount: 0, promotedCount: 0 };
  }

  const booking = await loadBookingForBedAllocation(db, bookingId);
  const { deletedCount, promotedCount } = await pruneAllocationsForBooking(
    db,
    bookingId,
    booking,
  );

  // #1686: auto-placement is scoped to THIS booking on its CURRENT nights, and to
  // the other half of its own split party (`placeLinkedHalvesMissingMinorBeds`).
  // previousRange no longer widens the planner scan (pruning already removed
  // stale rows), so a date change/cancellation never re-plans anyone else into
  // the freed beds. When the booking cannot receive allocations at all —
  // missing, soft-deleted, non-allocatable status (cancelled etc.), or an
  // empty range — skip the planner entirely: it would deterministically place
  // nothing, and cancel/delete flows call this inside their transactions.
  // ADR-001 short-circuit (#2285): a whole-lodge-held booking must never be
  // fed to the planner — the board already excludes it (bed-allocation-board
  // heldSpans), and the lifecycle must agree. Keyed on the flag, not the
  // status: a held booking sits in an ordinary allocatable status, so
  // BED_ALLOCATABLE_BOOKING_STATUSES alone cannot express this.
  const bookingCanReceiveAllocations = Boolean(
    booking &&
      !booking.deletedAt &&
      !booking.wholeLodgeHold &&
      isAllocatableBookingStatus(booking.status),
  );
  const currentRange = normalizeRange(
    bookingCanReceiveAllocations && booking
      ? { checkIn: booking.checkIn, checkOut: booking.checkOut }
      : null,
  );
  let createdCount = 0;
  if (booking && currentRange) {
    createdCount = await autoAllocateMissingBedNights({
      db,
      bookingId,
      range: currentRange,
      lodgeId: booking.lodgeId,
    });
    createdCount += await placeLinkedHalvesMissingMinorBeds(db, booking);
  }

  return { enabled: true, deletedCount, createdCount, promotedCount };
}

/**
 * Composition boundary for a transaction that already owns global lock(1): it
 * takes the booking's lodge key, then delegates. Call it before any member lock.
 * A caller that writes an existing booking row first must already hold that key
 * (ALP-1197: lodge-key-only writers wait in the other order); retaking it is safe.
 */
export async function reconcileBedAllocationsForBookingWithGlobalLockHeld(
  input: ReconcileBedAllocationsForBookingInput & {
    db: BedAllocationLifecycleDb;
  },
): Promise<BedAllocationLifecycleResult> {
  await assertGlobalLockHeld(input.db, "reconcileBedAllocationsForBookingWithGlobalLockHeld");

  const bookingKey = await input.db.booking.findUnique({
    where: { id: input.bookingId },
    select: { lodgeId: true },
  });
  if (bookingKey?.lodgeId) {
    await acquireLodgeCapacityLock(input.db, bookingKey.lodgeId);
  }
  return reconcileBedAllocationsForBookingWithLodgeLockHeld(input);
}

/**
 * Self-locking public boundary. It owns its transaction and acquires global
 * then the booking's immutable lodge key; composed transactions use one of the
 * explicit held entrypoints above. Mutable booking/allocation state is re-read
 * by the internal implementation after lock acquisition.
 */
export async function reconcileBedAllocationsForBooking(
  input: ReconcileBedAllocationsForBookingInput,
): Promise<BedAllocationLifecycleResult> {
  const runLocked = async (tx: BedAllocationLifecycleDb) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    return reconcileBedAllocationsForBookingWithGlobalLockHeld({
      ...input,
      db: tx,
    });
  };

  return prisma.$transaction(runLocked, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

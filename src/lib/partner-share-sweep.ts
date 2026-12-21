import type { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { BedAllocationDb } from "@/lib/bed-allocation-admin-contract";
import { sweepGuestName } from "@/lib/bed-allocation-sweep-name";
import { formatDateOnly } from "@/lib/date-only";
import { assertGlobalLockHeld } from "@/lib/global-lock-held";
import { assertLodgeCapacityLockHeld } from "@/lib/lodge-capacity-lock";
import logger from "@/lib/logger";
import { futurePartnerShareAllocationLodgeIds } from "@/lib/partner-share-sweep-locks";

// ---------------------------------------------------------------------------
// Stale partner-share sweep (#1756)
//
// Placement-time eligibility (mayShareDoubleBed) blocks NEW second occupants
// once a partner link dissolves or a member stops being an active adult, but
// rows placed while the pair qualified used to outlive those events. This
// sweep removes the affected pair's FUTURE (tonight onwards, NZ date-only)
// shared-double second-occupant rows, returning those guest-nights to the
// awaiting-allocation queue; past lodge nights are history and stay untouched.
// That window is deliberately NARROWER than the bed deactivate guard's, which
// #2628 widened to `getEarliestCurrentBedNightDate()` — last night onwards —
// because a guard REFUSES and must remember this morning's occupant, while this
// sweep DELETES and must not touch a night that has already been slept
// (INV-DATE-020, INV-CAP-010). Do not "align" the two. Only the `isSecondOccupant=true` row is ever deleted — the
// primary keeps their bed — so the sweep can never orphan a partner and needs
// no promotion pass (contrast the #1750 primary-removal paths). Callers run it
// on the same transaction as the event that broke the pair (link delete /
// member deactivation) and alert admins after commit
// (`sendAdminPartnerShareSweptAlert`). Not gated on the Bed Allocation module
// toggle: a stale row is invalid whether or not the board is currently
// enabled, and with the module unused the candidate set is simply empty.
// ---------------------------------------------------------------------------

export type PartnerSharedSweepReason =
  | "partner_link_dissolved"
  | "member_deactivated"
  | "member_age_tier_changed"
  | "members_merged";

const PARTNER_SHARE_SWEEP_REASON_LABELS: Record<PartnerSharedSweepReason, string> = {
  partner_link_dissolved: "Partner link dissolved",
  member_deactivated: "Member deactivated",
  member_age_tier_changed: "Member is no longer an adult",
  members_merged: "Members merged with no confirmed partnership",
};

/** Human phrase for a sweep reason, shared by the audit rows and admin alert. */
export function describePartnerSharedSweepReason(
  reason: PartnerSharedSweepReason,
): string {
  return PARTNER_SHARE_SWEEP_REASON_LABELS[reason];
}

export interface SweptPartnerSharedAllocation {
  allocationId: string;
  // The second occupant's booking (the removed row's side).
  bookingId: string;
  bookingGuestId: string;
  bedId: string;
  roomId: string;
  stayDate: Date;
  secondOccupantMemberId: string | null;
  secondOccupantName: string;
  // The bed-night's surviving primary — often a DIFFERENT booking (sharing
  // eligibility is member-level). Null only for an already-orphaned second
  // occupant swept via the single-member scope.
  primaryBookingId: string | null;
  primaryMemberId: string | null;
  primaryName: string | null;
}

export const SWEEP_ALLOCATION_SELECT = {
  id: true,
  bookingId: true,
  bookingGuestId: true,
  bedId: true,
  roomId: true,
  stayDate: true,
  bookingGuest: {
    select: { memberId: true, firstName: true, lastName: true },
  },
} as const;

type SweepAllocationRow = Prisma.BedAllocationGetPayload<{
  select: typeof SWEEP_ALLOCATION_SELECT;
}>;

export function sweepBedNightKey(bedId: string, stayDate: Date): string {
  return `${bedId}:${formatDateOnly(stayDate)}`;
}

/** Distinct swept lodge nights, ascending — for the admin alert. */
export function partnerShareSweepNights(
  swept: SweptPartnerSharedAllocation[],
): Date[] {
  const byKey = new Map<string, Date>();
  for (const row of swept) {
    byKey.set(formatDateOnly(row.stayDate), row.stayDate);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, date]) => date);
}

/**
 * The other member(s) of the swept bed-nights, for the deactivation/tier-change
 * call sites where the counterpart is only known from the rows themselves
 * (dissolve call sites already hold both partners' names).
 */
export function partnerShareSweepCounterpartNames(
  swept: SweptPartnerSharedAllocation[],
  memberId: string,
): string {
  const names = new Set<string>();
  let sawSelfPair = false;
  for (const row of swept) {
    if (row.secondOccupantMemberId !== memberId && row.secondOccupantName) {
      names.add(row.secondOccupantName);
    }
    if (row.primaryMemberId !== memberId && row.primaryName) {
      names.add(row.primaryName);
    }
    if (
      row.secondOccupantMemberId === memberId &&
      row.primaryMemberId === memberId
    ) {
      sawSelfPair = true;
    }
  }
  if (names.size > 0) return [...names].join(", ");
  // #2595 — the merge of two records that were each other's confirmed partners
  // and shared a bed. Both guest rows collapse onto the master, so BOTH sides
  // filter out here and the old fall-back told an officer the counterpart was
  // "Unknown member" — which reads like missing data rather than the truth,
  // which is that there is no longer a second person at all.
  if (sawSelfPair) return "the same member (a merged duplicate of themselves)";
  return "Unknown member";
}

export async function recordPartnerShareSweepAudits(
  db: BedAllocationDb,
  swept: SweptPartnerSharedAllocation[],
  reason: PartnerSharedSweepReason,
): Promise<void> {
  // One audit row per affected booking SIDE — the second occupant's booking
  // and the primary's booking when they differ (a couple sharing within one
  // booking gets a single row) — grouped so a multi-night sweep records a
  // nights list rather than a row per night.
  //
  // #2595 — the row must be enough to RESTORE what was removed. `allocationIds`
  // alone are not: they name rows that no longer exist. So the group also
  // carries the bed, room, booking-guest and occupant name for each swept
  // bed-night, in the same order as `stayDates`, which is everything an
  // operator needs to put the person back on that bed from the audit trail
  // alone. This matters more for merge than for the #1756 lifecycle events:
  // arm (b) of the merge sweep can remove a row on a THIRD party's booking (see
  // `sweepUnbackedFutureSharedDoublesWithLocksHeld`), whose owner had no part in
  // the merge and no other record of what happened.
  interface SweepAuditGroup {
    bookingId: string;
    role: "second_occupant" | "primary";
    counterpartBookingId: string | null;
    stayDates: string[];
    allocationIds: string[];
    bedIds: string[];
    roomIds: string[];
    bookingGuestIds: string[];
    secondOccupantNames: string[];
  }
  const groups = new Map<string, SweepAuditGroup>();
  const add = (
    bookingId: string,
    role: SweepAuditGroup["role"],
    counterpartBookingId: string | null,
    row: SweptPartnerSharedAllocation,
  ) => {
    const key = `${bookingId}:${role}:${counterpartBookingId ?? "none"}`;
    const group =
      groups.get(key) ??
      {
        bookingId,
        role,
        counterpartBookingId,
        stayDates: [],
        allocationIds: [],
        bedIds: [],
        roomIds: [],
        bookingGuestIds: [],
        secondOccupantNames: [],
      };
    group.stayDates.push(formatDateOnly(row.stayDate));
    group.allocationIds.push(row.allocationId);
    group.bedIds.push(row.bedId);
    group.roomIds.push(row.roomId);
    group.bookingGuestIds.push(row.bookingGuestId);
    group.secondOccupantNames.push(row.secondOccupantName);
    groups.set(key, group);
  };
  for (const row of swept) {
    add(row.bookingId, "second_occupant", row.primaryBookingId, row);
    if (row.primaryBookingId && row.primaryBookingId !== row.bookingId) {
      add(row.primaryBookingId, "primary", row.bookingId, row);
    }
  }

  const reasonLabel = describePartnerSharedSweepReason(reason).toLowerCase();
  // #2595 — the merge caller is the one that must NOT swallow an audit failure,
  // and the difference is the promise each caller makes.
  //
  // The #1756 lifecycle callers commit their sweep and then fire a best-effort
  // admin email; a lost audit row there costs a nudge on a short transaction the
  // operator just performed and can see the result of. Merge's justification for
  // the same fire-and-forget email is explicitly "the evidence is already
  // committed" — so if the evidence is what failed, the promise is void. Merge
  // also deletes rows on bookings whose owners were not party to the merge, and
  // the audit row is their ONLY record of it.
  //
  // A Postgres-level failure would abort merge's transaction anyway. What this
  // catches is the JS/Prisma-level failure inside `createAuditLog`, which the
  // shared catch below would otherwise swallow with the transaction still
  // healthy — committing a bed deletion whose only trace is a log line. Rolling
  // the merge back instead is safe and retryable: nothing has left the database.
  const auditFailureIsFatal = reason === "members_merged";
  for (const group of groups.values()) {
    // Best-effort for the #1756 lifecycle events, mirroring
    // recordPartnerPromotionAudit: an audit-write failure must never roll back a
    // committed sweep. It is recorded against each affected booking.
    //
    // `lodge` because the AFFECTED DOMAIN is a bed in a lodge room on a lodge
    // night — not because the removal is a system consequence of the pair
    // breaking and no member acted (#2730). This comment used to give that
    // second reason, which is classification by INITIATOR and is what the
    // owner's rule on #2581 forbids; the pointer above now leads to a corrected
    // rationale rather than the one that propagated the split.
    try {
      await createAuditLog(
        {
          action: "BED_ALLOCATION_PARTNER_SHARE_SWEPT",
          category: "lodge",
          entityType: "Booking",
          entityId: group.bookingId,
          targetId: group.bookingId,
          outcome: "success",
          summary:
            group.role === "second_occupant"
              ? `Second occupant removed from shared double bed back to the awaiting-allocation queue (${reasonLabel})`
              : `This booking's shared double bed lost its second occupant to the stale partner-share sweep (${reasonLabel})`,
          metadata: {
            // The mechanism's own issue for the four pair-breaking lifecycle
            // events; #2595 for the merge reconciliation, so an operator
            // reading the audit trail lands on the defect that added it.
            issue: reason === "members_merged" ? 2595 : 1756,
            reason,
            role: group.role,
            counterpartBookingId: group.counterpartBookingId,
            stayDates: group.stayDates,
            allocationIds: group.allocationIds,
            bedIds: group.bedIds,
            roomIds: group.roomIds,
            bookingGuestIds: group.bookingGuestIds,
            secondOccupantNames: group.secondOccupantNames,
          },
        },
        db,
      );
    } catch (err) {
      logger.error(
        { err, group, reason },
        "Failed to record partner share sweep audit",
      );
      if (auditFailureIsFatal) throw err;
    }
  }
}

/**
 * Internal sweep for callers that already hold the global cohort lock and all
 * affected lodge locks through `acquireFuturePartnerSharedAllocationLocks`.
 * The candidate rows are deliberately re-read after those locks. It is
 * idempotent and safe on empty sets: a second run finds no rows and writes
 * nothing.
 *
 * With `partnerMemberId`, only bed-nights whose occupants are exactly that
 * pair are swept. Without it (deactivation or ADULT-to-minor correction),
 * every future shared bed-night involving the member is swept on either side:
 * the second occupant is removed while the primary keeps the bed.
 *
 * Returns the removed rows so the caller can alert admins after the enclosing
 * transaction commits; external calls remain outside the transaction — and
 * `today` is how that promise survives #3123. It is the club's day as the
 * UTC-midnight `@db.Date` encoding (`INV-DATE-026`), resolved by the caller
 * BEFORE it opened this transaction and passed in as a value, because reading
 * the club's persisted timezone is itself a `clubTimeSettings.findUnique` and
 * this function runs under the global cohort key and every affected lodge key
 * (`INV-LOCK-004`). Required, never defaulted: the default is what let this
 * take the container's timezone rather than the club's (`INV-CONFIG-002`).
 * Give it the same value the lock prefix above was derived from.
 */
export async function sweepFuturePartnerSharedAllocationsWithLocksHeld(params: {
  memberId: string;
  partnerMemberId?: string;
  reason: PartnerSharedSweepReason;
  db: BedAllocationDb;
  today: Date;
}): Promise<SweptPartnerSharedAllocation[]> {
  await assertGlobalLockHeld(params.db, "sweepFuturePartnerSharedAllocationsWithLocksHeld");
  const lockLodgeIds = await futurePartnerShareAllocationLodgeIds(params.db, [params.memberId, ...(params.partnerMemberId ? [params.partnerMemberId] : [])], params.today);
  for (const lodgeId of new Set(lockLodgeIds)) {
    await assertLodgeCapacityLockHeld(params.db, lodgeId, "sweepFuturePartnerSharedAllocationsWithLocksHeld");
  }

  const db = params.db;
  const today = params.today;
  const scopeIds = params.partnerMemberId
    ? [params.memberId, params.partnerMemberId]
    : [params.memberId];

  // Second-occupant rows where a scoped member IS the second occupant.
  const candidates = new Map<string, SweepAllocationRow>();
  const secondRows = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: true,
      stayDate: { gte: today },
      bookingGuest: { memberId: { in: scopeIds } },
    },
    select: SWEEP_ALLOCATION_SELECT,
  });
  for (const row of secondRows) {
    candidates.set(row.id, row);
  }

  // Single-member scope only: the member may instead hold the PRIMARY side of
  // a shared double, in which case the partner sitting with them is the row to
  // remove. (On a pair dissolve the first query already saw whichever member
  // of the pair is the second occupant.)
  if (!params.partnerMemberId) {
    const primaryBedNights = await db.bedAllocation.findMany({
      where: {
        isSecondOccupant: false,
        stayDate: { gte: today },
        bookingGuest: { memberId: params.memberId },
      },
      select: { bedId: true, stayDate: true },
    });
    if (primaryBedNights.length > 0) {
      const partneredRows = await db.bedAllocation.findMany({
        where: {
          isSecondOccupant: true,
          OR: primaryBedNights.map((night) => ({
            bedId: night.bedId,
            stayDate: night.stayDate,
          })),
        },
        select: SWEEP_ALLOCATION_SELECT,
      });
      for (const row of partneredRows) {
        candidates.set(row.id, row);
      }
    }
  }

  if (candidates.size === 0) {
    return [];
  }

  // The primary occupant on each candidate bed-night: verifies the exact pair
  // on a dissolve and names the cross-booking side of the audit trail.
  const primaries = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: false,
      OR: [...candidates.values()].map((row) => ({
        bedId: row.bedId,
        stayDate: row.stayDate,
      })),
    },
    select: SWEEP_ALLOCATION_SELECT,
  });
  const primaryByBedNight = new Map(
    primaries.map((row) => [sweepBedNightKey(row.bedId, row.stayDate), row]),
  );

  const targets: SweptPartnerSharedAllocation[] = [];
  for (const row of candidates.values()) {
    const primary =
      primaryByBedNight.get(sweepBedNightKey(row.bedId, row.stayDate)) ?? null;
    if (params.partnerMemberId) {
      const occupantIds = new Set([
        row.bookingGuest.memberId,
        primary?.bookingGuest.memberId ?? null,
      ]);
      if (
        !occupantIds.has(params.memberId) ||
        !occupantIds.has(params.partnerMemberId)
      ) {
        continue;
      }
    }
    targets.push({
      allocationId: row.id,
      bookingId: row.bookingId,
      bookingGuestId: row.bookingGuestId,
      bedId: row.bedId,
      roomId: row.roomId,
      stayDate: row.stayDate,
      secondOccupantMemberId: row.bookingGuest.memberId,
      secondOccupantName: sweepGuestName(row.bookingGuest),
      primaryBookingId: primary?.bookingId ?? null,
      primaryMemberId: primary?.bookingGuest.memberId ?? null,
      primaryName: primary ? sweepGuestName(primary.bookingGuest) : null,
    });
  }
  if (targets.length === 0) {
    return [];
  }

  // Idempotent, race-safe delete: id-scoped AND re-checking isSecondOccupant,
  // so a row concurrently removed (or promoted to primary by an unrelated
  // #1750 repair) is skipped rather than a primary ever being deleted.
  await db.bedAllocation.deleteMany({
    where: {
      id: { in: targets.map((target) => target.allocationId) },
      isSecondOccupant: true,
    },
  });

  await recordPartnerShareSweepAudits(db, targets, params.reason);
  return targets;
}

import { Prisma, type PrismaClient } from "@prisma/client";

import { hostingCoverageReevaluationsWaitingToRun } from "@/lib/adult-member-hosting-coverage-queue";
import { lockAdultMemberHostingPolicySet } from "@/lib/adult-member-hosting-policy-set";
import { hostingCoverageParticipantOwnerId } from "@/lib/adult-member-hosting-queue-participants";
import { policyShowsGroupTripCover } from "@/lib/adult-member-hosting-stored-review";
import { HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES } from "@/lib/booking-status";
import { clubToday, dateOnlyInstantOf, requireCalendarDate } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { eachDateOnlyInRange, formatDateOnly } from "@/lib/date-only";
import { inAnyGroupTripWhere } from "@/lib/group-trip-identity";
import {
  enabledHostScopeList,
  resolveAdultMemberHostingPolicy,
  type ResolvedAdultMemberHostingPolicy,
} from "@/lib/policies/adult-member-hosting";

/**
 * The persisted policy columns needed to compare the effective rule before and
 * after a policy-set mutation. Keep this projection independent of revision and
 * capacity: neither changes whether an existing urgent coverage incident is a
 * valid instrument.
 */
export const HOSTING_POLICY_RECONCILIATION_SELECT = {
  id: true,
  scopeKey: true,
  lodgeId: true,
  mode: true,
  capacityMode: true,
  version: true,
  hostScopeSameBooking: true,
  hostScopeSameBookingOwner: true,
  // #3037. A policy edit that only turns Group Trip cover on or off still changes
  // which bookings are compliant, so it has to reach `incidentPolicyChanged` — an
  // omitted column here would read as "this row did not decide" on BOTH sides of
  // the before/after comparison and the edit would queue no re-evaluation at all.
  hostScopeSameGroupTrip: true,
} as const;

export type HostingPolicyReconciliationSnapshot = {
  id: string;
  scopeKey: string;
  lodgeId: string | null;
  mode: "INHERIT" | "DISABLED" | "ADMIN_REVIEW_REQUIRED" | "ENFORCED";
  capacityMode: "HOLD" | "NO_HOLD";
  version: number;
  hostScopeSameBooking: boolean | null;
  hostScopeSameBookingOwner: boolean | null;
  hostScopeSameGroupTrip: boolean | null;
};

type HostingPolicyReconciliationDb = Pick<
  PrismaClient,
  "adultMemberHostingPolicy" | "booking" | "hostingCoverageReevaluation"
>;

function incidentMaterialPolicy(
  rows: readonly HostingPolicyReconciliationSnapshot[],
  lodgeId: string,
): Pick<ResolvedAdultMemberHostingPolicy, "mode" | "hostScopes"> {
  const resolved = resolveAdultMemberHostingPolicy(rows, lodgeId);
  return { mode: resolved.mode, hostScopes: resolved.hostScopes };
}

function incidentPolicyChanged(
  beforeRows: readonly HostingPolicyReconciliationSnapshot[],
  afterRows: readonly HostingPolicyReconciliationSnapshot[],
  lodgeId: string,
): boolean {
  const before = incidentMaterialPolicy(beforeRows, lodgeId);
  const after = incidentMaterialPolicy(afterRows, lodgeId);
  // THE WHOLE SCOPE SET, COMPARED AS A SET (#3037). This used to name the two
  // #2569 booleans one at a time, and a third scope therefore arrived silently
  // invisible: an admin who toggled ONLY Group Trip cover got a correct write and
  // a correct version bump and ZERO queue rows, so no incident opened, refreshed
  // or closed under the rule they had just changed. `enabledHostScopeList`
  // filters `ADULT_MEMBER_HOST_SCOPES` in its own fixed order, so the joined
  // lists are equal exactly when the enabled sets are, and a fourth scope is
  // compared here the day it is added rather than the day somebody remembers.
  return (
    before.mode !== after.mode ||
    enabledHostScopeList(before.hostScopes).join(",") !==
      enabledHostScopeList(after.hostScopes).join(",")
  );
}

/**
 * The bookings a material policy change re-queues: accepted with a night still
 * ahead, or carrying an active incident.
 *
 * Exported because the kiosk relies on it (#5239): a policy window — the Group
 * Trip scope off, or the rule `DISABLED` at the lodge — is a time when a sibling's
 * change queues nothing, and only bookings in this set are re-checked when it
 * ends. So the kiosk shows sibling cover only for cards this predicate matches,
 * read through this one definition rather than a copy of it.
 *
 * `today` is the club's today as its date-only instant: `Booking.checkOut` is
 * `@db.Date`, so the bound is the UTC-midnight encoding of a calendar day, not
 * an instant boundary.
 */
export function hostingPolicyReconciliationCandidateWhere(
  today: Date,
): Prisma.BookingWhereInput {
  return {
    OR: [
      {
        deletedAt: null,
        status: { in: [...HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES] },
        checkOut: { gt: today },
      },
      { hostingCoverageIncidents: { some: { resolvedAt: null } } },
    ],
  };
}

/**
 * Durably schedule every accepted booking, plus every booking with a currently
 * active incident, whose effective enforcement mode or host-scope set changed
 * in the policy mutation that just ran.
 *
 * This runs INSIDE the authoritative policy transaction, after its writes. Each
 * queue item still names exactly one booking owner, one lodge and that booking's
 * explicit lodge nights; policy administration never introduces a lodge-wide
 * work item. The post-commit drain then re-reads current facts and either opens
 * a newly-required incident, closes one that is no longer applicable, or
 * refreshes it under the new scope set.
 *
 * TWO BOUNDED DATABASE CALLS follow the after-policy read: one candidate booking
 * read and, when at least one lodge was affected, one `createMany`. There is no
 * per-booking query or insert. Each resulting row is still bounded to exactly
 * one owner, lodge and explicit night list; the cardinality of the write is the
 * complete finite candidate result, because truncating a policy-wide repair
 * would silently leave accepted bookings under the old rule.
 *
 * Reading every accepted booking is necessary for a tightening: a compliant
 * confirmed booking has no active incident yet, but the new rule may make it
 * uncovered. Reading active incidents as the other OR branch is necessary for
 * a relaxation: an incident still has to close even if its booking has since
 * left the accepted status set. A club-wide row can affect different lodges
 * through different inheritance paths, so before/after policy is resolved once
 * per candidate lodge rather than inferred from the edited row.
 */
export async function enqueueActiveHostingIncidentPolicyReconciliation(
  params: {
    beforePolicies: readonly HostingPolicyReconciliationSnapshot[];
    /** Test seam for the lodge-night boundary. */
    todayDateOnly?: string;
  },
  db: HostingPolicyReconciliationDb,
): Promise<number> {
  const { afterPolicies, candidates } = await readPoliciesAndCandidates(
    params.todayDateOnly,
    null,
    db,
  );
  const queueRows = policyQueueRows(candidates, (lodgeId) =>
    incidentPolicyChanged(params.beforePolicies, afterPolicies, lodgeId),
  );
  if (queueRows.length === 0) return 0;

  const created = await db.hostingCoverageReevaluation.createMany({
    data: queueRows,
  });
  return created.count;
}

/**
 * The after-deploy repair for the blue/green overlap of #5572 (INV-HOST-045,
 * owner decision 29 Nov 2026: re-queue after deploy).
 *
 * Before #5572 a review-only (`ADMIN_REVIEW_REQUIRED`) lodge queued no cover
 * re-check when a sibling was reverted or an adult's standing changed. While
 * the old colour drains it still queues none, so a Group Trip booking stamped
 * by the new colour can keep showing an adult on the kiosk who no longer
 * covers it. This queues one re-check per Group Trip booking at every lodge
 * whose resolved rule is review-only with Group Trip cover on, using the same
 * candidate set, row shape and `SYSTEM_CHANGE` cause as a policy edit — the
 * drain then re-reconciles and re-stamps each booking's review snapshot and
 * opens no incident there.
 *
 * The CALLER holds the hosting policy-set key (`lockAdultMemberHostingPolicySet`)
 * for the transaction, exactly as a policy edit does: that is what excludes a
 * member merge while bookings are enumerated and rows inserted.
 *
 * Idempotent while its rows wait: a booking is skipped only when a row about it
 * is still waiting to run from the start and names the same owner and lodge and
 * every night this one would (`hostingCoverageReevaluationsWaitingToRun`), so a
 * second run before the drain adds nothing. A processed or retired row, a row a
 * worker holds, and a row with another owner or fewer nights do not count: none
 * of them promises the full re-check, so the booking is queued again. A run
 * after the drain queues the re-check again, which the drain settles to the
 * same answer.
 */
export async function enqueueReviewOnlyGroupTripCoverageRecheck(
  params: {
    /** Count what would be queued and write nothing. */
    dryRun?: boolean;
    /** Test seam for the lodge-night boundary. */
    todayDateOnly?: string;
  },
  db: HostingPolicyReconciliationDb,
): Promise<{ queued: number; alreadyPending: number }> {
  const { afterPolicies, candidates } = await readPoliciesAndCandidates(
    params.todayDateOnly,
    inAnyGroupTripWhere(),
    db,
  );
  const reviewOnly = (lodgeId: string): boolean => {
    const resolved = resolveAdultMemberHostingPolicy(afterPolicies, lodgeId);
    return (
      resolved.mode === "ADMIN_REVIEW_REQUIRED" &&
      policyShowsGroupTripCover(resolved)
    );
  };
  const rows = policyQueueRows(candidates, reviewOnly);
  if (rows.length === 0) return { queued: 0, alreadyPending: 0 };

  const waiting = await hostingCoverageReevaluationsWaitingToRun(
    rows.map((row) => row.sourceBookingId),
    db,
  );
  const fresh = rows.filter(
    (row) =>
      !waiting.some(
        (queued) =>
          queued.sourceBookingId === row.sourceBookingId &&
          queued.memberId === row.memberId &&
          queued.lodgeId === row.lodgeId &&
          row.nights.every((night) => queued.nights.includes(night)),
      ),
  );
  const alreadyPending = rows.length - fresh.length;
  if (fresh.length === 0 || params.dryRun) {
    return { queued: params.dryRun ? fresh.length : 0, alreadyPending };
  }

  const created = await db.hostingCoverageReevaluation.createMany({
    data: fresh,
  });
  return { queued: created.count, alreadyPending };
}

/**
 * `enqueueReviewOnlyGroupTripCoverageRecheck` in its own transaction, behind
 * the hosting policy-set key a policy edit takes, so it composes exactly as the
 * policy route does (docs/CONCURRENCY_AND_LOCKING.md, the policy-set key) and
 * adds no lock order. The entry point of
 * `scripts/hosting-review-only-group-trip-recheck.ts`.
 *
 * The key is taken blocking, so the wait for it counts against the
 * transaction's own time limit. Prisma's default of five seconds would end the
 * run behind any member merge still working; the limit here outlasts merge's
 * 120-second budget. Running out is safe either way: nothing is written, and
 * the operator runs it again.
 */
const REVIEW_ONLY_RECHECK_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 150_000,
} as const;

export async function requeueReviewOnlyGroupTripCoverage(
  prisma: Pick<PrismaClient, "$transaction">,
  params: { dryRun: boolean; todayDateOnly?: string },
): Promise<{ queued: number; alreadyPending: number }> {
  return prisma.$transaction(async (tx) => {
    await lockAdultMemberHostingPolicySet(tx);
    return enqueueReviewOnlyGroupTripCoverageRecheck(params, tx);
  }, REVIEW_ONLY_RECHECK_TRANSACTION_OPTIONS);
}

async function readPoliciesAndCandidates(
  todayDateOnlySeam: string | undefined,
  narrow: Prisma.BookingWhereInput | null,
  db: HostingPolicyReconciliationDb,
) {
  // The club's own lodge-night boundary, from its PERSISTED timezone rather
  // than the container's (#3123, INV-CONFIG-002). The CLI-safe runtime reader:
  // `src/instrumentation.node.ts` reaches this module through
  // `config-transfer/bootstrap-import`, where `server-only` throws at import.
  // Resolved once, before the query below, and only when the test seam has not
  // supplied the day.
  const todayDateOnly = todayDateOnlySeam
    ? requireCalendarDate(todayDateOnlySeam)
    : clubToday(await readClubTimeZoneOutsideRequest());

  const afterPolicies = (await db.adultMemberHostingPolicy.findMany({
    select: HOSTING_POLICY_RECONCILIATION_SELECT,
  })) as HostingPolicyReconciliationSnapshot[];

  const candidateWhere = hostingPolicyReconciliationCandidateWhere(
    dateOnlyInstantOf(todayDateOnly),
  );
  const candidates = await db.booking.findMany({
    where: narrow ? { AND: [candidateWhere, narrow] } : candidateWhere,
    orderBy: [{ checkIn: "asc" }, { id: "asc" }],
    select: {
      id: true,
      memberId: true,
      lodgeId: true,
      checkIn: true,
      checkOut: true,
    },
  });
  return { afterPolicies, candidates };
}

/** One queue row as written, with the scope it re-checks typed for comparison. */
type PolicyQueueRow = Prisma.HostingCoverageReevaluationCreateManyInput & {
  sourceBookingId: string;
  nights: string[];
};

function policyQueueRows(
  candidates: readonly {
    id: string;
    memberId: string | null;
    lodgeId: string;
    checkIn: Date;
    checkOut: Date;
  }[],
  lodgeAffected: (lodgeId: string) => boolean,
): PolicyQueueRow[] {
  const affectedByLodge = new Map<string, boolean>();
  const queueRows: PolicyQueueRow[] = [];
  for (const booking of candidates) {
    let affected = affectedByLodge.get(booking.lodgeId);
    if (affected === undefined) {
      affected = lodgeAffected(booking.lodgeId);
      affectedByLodge.set(booking.lodgeId, affected);
    }
    if (!affected) continue;

    const nights = eachDateOnlyInRange(booking.checkIn, booking.checkOut).map(
      formatDateOnly,
    );
    if (nights.length === 0) continue;
    // #3369: hosting coverage is about the nights a MEMBER holds and whether a
    // qualifying adult covers them. An organisation holds no member-nights, so
    // there is nothing to re-evaluate for its booking. THE shared predicate
    // rather than a third spelling of it (#3480, `INV-SSOT-001`).
    const coverageMemberId = hostingCoverageParticipantOwnerId(booking);
    if (coverageMemberId === null) continue;
    queueRows.push({
      memberId: coverageMemberId,
      lodgeId: booking.lodgeId,
      nights,
      cause: "SYSTEM_CHANGE",
      sourceBookingId: booking.id,
      // The policy mutation has its own admin audit row. This background
      // consequence is a system transition, not an officer override, and must
      // not retain a stale admin id until the queue eventually drains.
      actorMemberId: null,
      reason: null,
    });
  }
  return queueRows;
}

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { GROUP_TRIP_COVERAGE_DEPENDENT_LIMIT } from "@/lib/adult-member-hosting-coverage-ceilings";
import {
  enqueueActiveHostingIncidentPolicyReconciliation,
  enqueueReviewOnlyGroupTripCoverageRecheck,
  requeueReviewOnlyGroupTripCoverage,
  type HostingPolicyReconciliationSnapshot,
} from "@/lib/adult-member-hosting-policy-reconciliation";
import { ADULT_MEMBER_HOSTING_POLICY_SET_LOCK_KEY } from "@/lib/adult-member-hosting-policy-set";
import { inAnyGroupTripWhere } from "@/lib/group-trip-identity";
import { kioskPendingReevaluationWhere } from "@/lib/kiosk-group-trip";

const club = (
  overrides: Partial<HostingPolicyReconciliationSnapshot> = {},
): HostingPolicyReconciliationSnapshot => ({
  id: "club-policy",
  scopeKey: "club-wide",
  lodgeId: null,
  mode: "ENFORCED",
  capacityMode: "NO_HOLD",
  version: 1,
  hostScopeSameBooking: true,
  hostScopeSameBookingOwner: false,
  hostScopeSameGroupTrip: false,
  ...overrides,
});

const lodge = (
  lodgeId: string,
  overrides: Partial<HostingPolicyReconciliationSnapshot> = {},
): HostingPolicyReconciliationSnapshot => ({
  id: `policy-${lodgeId}`,
  scopeKey: lodgeId,
  lodgeId,
  mode: "INHERIT",
  capacityMode: "NO_HOLD",
  version: 1,
  hostScopeSameBooking: null,
  hostScopeSameBookingOwner: null,
  hostScopeSameGroupTrip: null,
  ...overrides,
});

function candidate(id: string, lodgeId: string, memberId = `owner-${id}`) {
  return {
    id: `booking-${id}`,
    memberId,
    lodgeId,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
  };
}

function dbDouble(params: {
  afterPolicies: HostingPolicyReconciliationSnapshot[];
  candidates: ReturnType<typeof candidate>[];
}) {
  const createMany = vi.fn(
    async ({ data }: { data: Array<Record<string, unknown>> }) => ({
      count: data.length,
    }),
  );
  const findCandidates = vi.fn().mockResolvedValue(params.candidates);
  const findPolicies = vi.fn().mockResolvedValue(params.afterPolicies);
  return {
    createMany,
    findCandidates,
    findPolicies,
    db: {
      adultMemberHostingPolicy: { findMany: findPolicies },
      booking: { findMany: findCandidates },
      hostingCoverageReevaluation: { createMany },
    } as never,
  };
}

describe("adult-hosting policy incident reconciliation", () => {
  it("discovers a confirmed booking with no incident when policy tightens", async () => {
    const before = [club({ mode: "ADMIN_REVIEW_REQUIRED" })];
    const { db, createMany, findCandidates } = dbDouble({
      afterPolicies: [club({ mode: "ENFORCED", version: 2 })],
      candidates: [candidate("accepted", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before, todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toBe(1);
    expect(findCandidates).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            deletedAt: null,
            status: { in: ["CONFIRMED", "PAID"] },
            checkOut: { gt: new Date("2026-08-01T00:00:00.000Z") },
          },
          { hostingCoverageIncidents: { some: { resolvedAt: null } } },
        ],
      },
      orderBy: [{ checkIn: "asc" }, { id: "asc" }],
      select: {
        id: true,
        memberId: true,
        lodgeId: true,
        checkIn: true,
        checkOut: true,
      },
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          memberId: "owner-accepted",
          lodgeId: "lodge-a",
          nights: ["2026-08-01", "2026-08-02"],
          cause: "SYSTEM_CHANGE",
          sourceBookingId: "booking-accepted",
          actorMemberId: null,
          reason: null,
        }),
      ],
    });
  });

  it("keeps an active-incident booking as a relaxation closure candidate", async () => {
    const before = [club({ mode: "ENFORCED" })];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ mode: "DISABLED", version: 2 })],
      // The query's active-incident OR branch returns this even if it has left
      // the accepted status set; the drain must still close its incident.
      candidates: [candidate("cancelled-with-incident", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          sourceBookingId: "booking-cancelled-with-incident",
          cause: "SYSTEM_CHANGE",
        }),
      ],
    });
  });

  it("uses one set-based insert for every affected booking and never stamps the admin actor", async () => {
    const before = [club({ mode: "ADMIN_REVIEW_REQUIRED" })];
    const { db, createMany, findCandidates, findPolicies } = dbDouble({
      afterPolicies: [club({ mode: "ENFORCED", version: 2 })],
      candidates: [
        candidate("a", "lodge-a"),
        candidate("b", "lodge-a"),
        candidate("c", "lodge-b"),
      ],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(3);
    expect(findPolicies).toHaveBeenCalledTimes(1);
    expect(findCandidates).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledTimes(1);
    const rows = createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceBookingId: "booking-a" }),
        expect.objectContaining({ sourceBookingId: "booking-b" }),
        expect.objectContaining({ sourceBookingId: "booking-c" }),
      ]),
    );
    expect(rows.every((row) => row.actorMemberId === null)).toBe(true);
  });

  it("queues only lodges whose effective inherited policy changed", async () => {
    const before = [
      club({ mode: "ENFORCED" }),
      lodge("lodge-b", {
        mode: "ENFORCED",
        hostScopeSameBooking: true,
        hostScopeSameBookingOwner: false,
      }),
    ];
    const { db, createMany } = dbDouble({
      afterPolicies: [
        club({ mode: "ADMIN_REVIEW_REQUIRED", version: 2 }),
        before[1],
      ],
      candidates: [candidate("a", "lodge-a"), candidate("b", "lodge-b")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(1);
    expect(createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ sourceBookingId: "booking-a" }),
    ]);
  });

  it("queues a still-enforced booking when its effective host scopes change", async () => {
    const before = [club()];
    const { db, createMany } = dbDouble({
      afterPolicies: [
        club({
          version: 2,
          hostScopeSameBookingOwner: true,
        }),
      ],
      candidates: [candidate("a", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(1);
    expect(createMany).toHaveBeenCalledTimes(1);
  });

  it("queues when a policy edit turns Group Trip cover on and nothing else", async () => {
    // #3037. The twin of the same-owner case above. `incidentPolicyChanged` once
    // compared only `mode`, `sameBooking` and `sameBookingOwner`, so this exact
    // edit — the admin ticks Group Trip and saves — wrote the row, bumped the
    // version and queued NOTHING: no incident opened under the new wider rule,
    // none refreshed, none closed.
    const before = [club()];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, hostScopeSameGroupTrip: true })],
      candidates: [candidate("a", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(1);
    expect(createMany).toHaveBeenCalledTimes(1);
  });

  it("queues when a policy edit turns Group Trip cover off and nothing else", async () => {
    // The relaxation's mirror, and the more dangerous direction: a booking that
    // was compliant ONLY through a sibling Group Trip booking is uncovered the
    // moment the club unticks the box, and its incident can only open if this
    // edit queues.
    const before = [club({ hostScopeSameGroupTrip: true })];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, hostScopeSameGroupTrip: false })],
      candidates: [candidate("a", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(1);
    expect(createMany).toHaveBeenCalledTimes(1);
  });

  it("does not write queue rows for revision or capacity-only changes", async () => {
    const before = [club()];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, capacityMode: "HOLD" })],
      candidates: [candidate("a", "lodge-a")],
    });

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).resolves.toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("propagates a bulk enqueue failure so the policy transaction can roll back", async () => {
    const before = [club()];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ mode: "DISABLED", version: 2 })],
      candidates: [candidate("a", "lodge-a")],
    });
    createMany.mockRejectedValueOnce(new Error("queue unavailable"));

    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: before },
        db,
      ),
    ).rejects.toThrow("queue unavailable");
  });
});

// #5239: the kiosk shows Group Trip sibling cover again, and a policy window —
// the scope off, or the lodge out of ENFORCED — is a time when a sibling's change
// queues nothing. Closing the window must therefore leave a pending row the
// kiosk's own-owner read can see for every booking it re-checks, however many.
describe("policy windows end with a re-check the kiosk can see (#5239, INV-HOST-045)", () => {
  /** Every created row, checked against the kiosk's pending-row predicate. */
  function kioskSeesEveryRow(
    rows: Array<Record<string, unknown>>,
    candidates: ReturnType<typeof candidate>[],
  ) {
    expect(rows.map((row) => row.sourceBookingId)).toEqual(
      candidates.map((booking) => booking.id),
    );
    for (const booking of candidates) {
      const row = rows.find((item) => item.sourceBookingId === booking.id);
      expect(
        matchesWhere(
          // A freshly written row is unprocessed: the column defaults to NULL.
          { processedAt: null, ...row },
          kioskPendingReevaluationWhere(booking.lodgeId, [booking.memberId]),
        ),
        `INV-HOST-045 (docs/invariants/adult-member-hosting.md): ${booking.id}'s ` +
          "owner must hold a pending row the kiosk's own-owner read can see",
      ).toBe(true);
    }
  }

  it("re-queues every booking when the club turns Group Trip cover back on through an inheriting lodge", async () => {
    const before = [club({ hostScopeSameGroupTrip: false }), lodge("lodge-a")];
    const candidates = [candidate("a", "lodge-a"), candidate("b", "lodge-a")];
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, hostScopeSameGroupTrip: true }), lodge("lodge-a")],
      candidates,
    });
    await enqueueActiveHostingIncidentPolicyReconciliation(
      { beforePolicies: before, todayDateOnly: "2026-08-01" },
      db,
    );
    kioskSeesEveryRow(createMany.mock.calls[0][0].data, candidates);
  });

  it("re-queues nothing at a lodge whose own override kept its scopes", async () => {
    const override = lodge("lodge-b", {
      mode: "ENFORCED",
      hostScopeSameBooking: true,
      hostScopeSameBookingOwner: false,
      hostScopeSameGroupTrip: true,
    });
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, hostScopeSameGroupTrip: true }), override],
      candidates: [candidate("b", "lodge-b")],
    });
    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        { beforePolicies: [club(), override], todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("re-queues past the Group Trip fan-out ceiling when a lodge returns to ENFORCED", async () => {
    // The fan-out is capped; policy reconciliation is not, and must not be: a
    // window that ends with some bookings un-queued would let the kiosk show
    // their old evidence as current.
    const candidates = Array.from(
      { length: GROUP_TRIP_COVERAGE_DEPENDENT_LIMIT + 20 },
      (_, index) => candidate(String(index).padStart(3, "0"), "lodge-a"),
    );
    const { db, createMany } = dbDouble({
      afterPolicies: [club({ version: 2, mode: "ENFORCED", hostScopeSameGroupTrip: true })],
      candidates,
    });
    await expect(
      enqueueActiveHostingIncidentPolicyReconciliation(
        {
          beforePolicies: [club({ mode: "ADMIN_REVIEW_REQUIRED", hostScopeSameGroupTrip: true })],
          todayDateOnly: "2026-08-01",
        },
        db,
      ),
    ).resolves.toBe(candidates.length);
    kioskSeesEveryRow(createMany.mock.calls[0][0].data, candidates);
  });
});

describe("#5572 after-deploy re-queue at review-only lodges", () => {
  const reviewOnlyTrips = lodge("lodge-review", {
    mode: "ADMIN_REVIEW_REQUIRED",
    hostScopeSameBooking: true,
    hostScopeSameBookingOwner: false,
    hostScopeSameGroupTrip: true,
  });

  /** A queue row about `candidate(id, "lodge-review")`, waiting to run in full. */
  function queueRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      sourceBookingId: `booking-${id}`,
      memberId: `owner-${id}`,
      lodgeId: "lodge-review",
      nights: ["2026-08-01", "2026-08-02"],
      processedAt: null,
      attempts: 0,
      claimToken: null,
      claimExpiresAt: null,
      ...overrides,
    };
  }

  function recheckDouble(params: {
    afterPolicies: HostingPolicyReconciliationSnapshot[];
    candidates: ReturnType<typeof candidate>[];
    queueRows?: ReturnType<typeof queueRow>[];
  }) {
    const double = dbDouble(params);
    // The stored rows answer the production `where`, as PostgreSQL would: a
    // double that returned them whatever was asked would pass with the filter
    // deleted.
    const findQueued = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      (params.queueRows ?? []).filter((row) => matchesWhere(row, where)),
    );
    const db = double.db as unknown as {
      hostingCoverageReevaluation: Record<string, unknown>;
    };
    db.hostingCoverageReevaluation.findMany = findQueued;
    return { ...double, findQueued };
  }

  it("queues each Group Trip booking at a review-only lodge, and only there", async () => {
    const { db, createMany, findCandidates } = recheckDouble({
      afterPolicies: [
        // Enforced club-wide, Group Trip cover off; lodge-enforced inherits it.
        club({ mode: "ENFORCED" }),
        lodge("lodge-enforced-trips", {
          mode: "ENFORCED",
          hostScopeSameBooking: true,
          hostScopeSameBookingOwner: false,
          hostScopeSameGroupTrip: true,
        }),
        reviewOnlyTrips,
        lodge("lodge-review-no-trips", { mode: "ADMIN_REVIEW_REQUIRED" }),
        lodge("lodge-disabled", { mode: "DISABLED" }),
      ],
      candidates: [
        candidate("review", "lodge-review"),
        candidate("enforced", "lodge-enforced-trips"),
        candidate("no-trips", "lodge-review-no-trips"),
        candidate("disabled", "lodge-disabled"),
      ],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 1, alreadyPending: 0 });
    // Narrowed to bookings in some Group Trip, on top of the policy candidates.
    expect(findCandidates.mock.calls[0][0].where).toEqual({
      AND: [expect.any(Object), inAnyGroupTripWhere()],
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          memberId: "owner-review",
          lodgeId: "lodge-review",
          nights: ["2026-08-01", "2026-08-02"],
          cause: "SYSTEM_CHANGE",
          sourceBookingId: "booking-review",
          actorMemberId: null,
        }),
      ],
    });
  });

  it("is idempotent while a booking's re-check is still queued", async () => {
    const { db, createMany } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [candidate("queued", "lodge-review"), candidate("new", "lodge-review")],
      queueRows: [
        queueRow("queued"),
        // A lease that has run out is claimable again, so it still counts.
        queueRow("queued", {
          attempts: 1,
          claimToken: "abandoned",
          claimExpiresAt: new Date("2026-06-30T23:00:00.000Z"),
        }),
      ],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 1, alreadyPending: 1 });
    expect(createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ sourceBookingId: "booking-new" }),
    ]);
  });

  it.each([
    ["was already processed", { processedAt: new Date("2026-06-30T00:00:00.000Z") }],
    ["is retired at the attempt limit", { attempts: 5 }],
    [
      "is held by a worker that may already have re-read its facts",
      { attempts: 1, claimToken: "live", claimExpiresAt: new Date("2026-07-01T00:10:00.000Z") },
    ],
    ["covers fewer nights", { nights: ["2026-08-01"] }],
    ["names another owner", { memberId: "owner-before-a-transfer" }],
    ["names another lodge", { lodgeId: "lodge-elsewhere" }],
    ["carries a night list that is not one", { nights: "2026-08-01" }],
  ])("queues the booking again when its only row %s", async (_why, overrides) => {
    const { db, createMany } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [candidate("a", "lodge-review")],
      queueRows: [queueRow("a", overrides)],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 1, alreadyPending: 0 });
    expect(createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ sourceBookingId: "booking-a" }),
    ]);
  });

  it("counts a waiting row that covers more nights than the booking has", async () => {
    const { db, createMany } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [candidate("a", "lodge-review")],
      queueRows: [
        queueRow("a", { nights: ["2026-07-31", "2026-08-01", "2026-08-02"] }),
      ],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 0, alreadyPending: 1 });
    expect(createMany).not.toHaveBeenCalled();
  });

  it("queues a booking whose nights sit inside another booking's waiting row", async () => {
    // One owner, two Group Trip bookings at the same review-only lodge: A holds
    // 1 to 3 August and B the 2nd alone. A's waiting row names the same owner
    // and lodge and covers B's night, but it is a re-check of A, not of B.
    const longer = {
      ...candidate("a", "lodge-review", "owner-shared"),
      checkOut: new Date("2026-08-04T00:00:00.000Z"),
    };
    const inside = {
      ...candidate("b", "lodge-review", "owner-shared"),
      checkIn: new Date("2026-08-02T00:00:00.000Z"),
      checkOut: new Date("2026-08-03T00:00:00.000Z"),
    };
    const { db, createMany } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [longer, inside],
      queueRows: [
        queueRow("a", {
          memberId: "owner-shared",
          nights: ["2026-08-01", "2026-08-02", "2026-08-03"],
        }),
      ],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 1, alreadyPending: 1 });
    expect(createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({
        sourceBookingId: "booking-b",
        memberId: "owner-shared",
        lodgeId: "lodge-review",
        nights: ["2026-08-02"],
      }),
    ]);
  });

  it("writes nothing on a dry run", async () => {
    const { db, createMany } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [candidate("a", "lodge-review"), candidate("b", "lodge-review")],
    });

    await expect(
      enqueueReviewOnlyGroupTripCoverageRecheck(
        { dryRun: true, todayDateOnly: "2026-08-01" },
        db,
      ),
    ).resolves.toEqual({ queued: 2, alreadyPending: 0 });
    expect(createMany).not.toHaveBeenCalled();
  });

  it("takes the hosting policy-set key before it reads anything", async () => {
    const { db, findPolicies } = recheckDouble({
      afterPolicies: [reviewOnlyTrips],
      candidates: [],
    });
    const order: string[] = [];
    const executeRaw = vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) => {
      order.push(`lock:${args[0].join("")}`);
      return 1;
    });
    findPolicies.mockImplementation(async () => {
      order.push("read-policies");
      return [reviewOnlyTrips];
    });
    const tx = Object.assign(db as object, { $executeRaw: executeRaw });
    const prisma = {
      $transaction: vi.fn<
        (fn: (client: unknown) => unknown, options?: unknown) => Promise<unknown>
      >(async (fn) => fn(tx)),
    };

    await requeueReviewOnlyGroupTripCoverage(prisma as never, {
      dryRun: false,
      todayDateOnly: "2026-08-01",
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The blocking key can wait out a member merge (120 s), so the limit is
    // explicit and longer than that, never Prisma's five-second default.
    expect(prisma.$transaction.mock.calls[0][1]).toEqual({
      maxWait: 10_000,
      timeout: 150_000,
    });
    expect(order[0]).toMatch(/^lock:SELECT pg_advisory_xact_lock\(hashtext\(/);
    expect(executeRaw.mock.calls[0][1]).toBe(ADULT_MEMBER_HOSTING_POLICY_SET_LOCK_KEY);
    expect(order[1]).toBe("read-policies");
  });
});

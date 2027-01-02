import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeatureFlags } from "@/config/schema";
import {
  MANUAL_SETTLEMENT_CONFLICT_EVENT_REASON,
  MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON,
  SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_REASON,
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
  IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON,
  IB_LATE_CASH_UNPROVED_EVENT_REASON,
  IB_LATE_CASH_CLOSED_TASK_EVENT_REASON,
  BANK_REFUND_HELD_EVENT_REASON,
  BANK_REFUND_TO_CHECK_EVENT_REASON,
  IB_LATE_CASH_NOTE_REFUND_EVENT_REASON,
  GROUP_JOINER_PAYS_OWN_EVENT_REASON,
} from "@/lib/manual-settlement-reversal-event";
import {
  getStuckStateDashboard,
  type StuckStateDashboardDependencies,
} from "@/lib/stuck-state-dashboard";
import {
  STUCK_STATE_AFFECTED_COUNT_TTL_MS,
  getStuckStateAffectedCount,
  resetStuckStateAffectedCountCache,
} from "@/lib/stuck-state-affected-count";
import { EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT } from "@/lib/card-refund-repair-copy";
import type { BookingMoneyCensusSummary } from "@/lib/booking-money-census-summary";
import { STUCK_STATE_DETAIL_ROW_CAP } from "@/lib/stuck-state-payment-signals";
import { adminAnchorHref, adminHref, servedAdminPathname } from "@/lib/admin-hubs";

const modulesOn: FeatureFlags = {
  kiosk: true,
  chores: true,
  financeDashboard: true,
  waitlist: true,
  xeroIntegration: true,
  bedAllocation: true,
  internetBankingPayments: true,
  addressAutocomplete: true,
  groupBookings: true,
  lockers: true,
  induction: true,
  workParties: true,
  promoCodes: true,
  hutLeaders: true,
  communications: true,
  skifieldConditions: true,
  skifieldWhakapapa: true,
  twoFactor: false,
  magicLink: false,
  googleLogin: false,
  analytics: false,
  lobbyDisplay: false,
  aiAssistant: false,
  memberNotices: true,
  eventsCalendar: true,
  memberGuests: false,
  aiDiagnostics: false,
  maintenanceReports: true,
  alpineCentralServer: false,
  commsPortal: false,
  mcpServer: false,
  memberLodgeRoster: false,
  foodOrders: false,
  multiPromoCodes: false,
};

function emptyEmailResponses() {
  return {
    deliverability: {
      summary: {
        activeCount: 0,
        bounceCount: 0,
        complaintCount: 0,
        eventsLast24h: 0,
      },
      suppressions: [],
    },
    exhaustedFailures: {
      summary: {
        activeCount: 0,
        reviewedCount: 0,
        scannedCount: 0,
        maxAttempts: 3,
      },
      failures: [],
      recentlyReviewed: [],
    },
    adminAlertDelivery: {
      summary: {
        recentCount: 0,
        lookbackDays: 7,
      },
      escalations: [],
    },
    tokenRecovery: {
      summary: {
        activeCount: 0,
        reissuedCount: 0,
        scannedCount: 0,
      },
      failures: [],
      recentlyReissued: [],
    },
  };
}

/**
 * `count` uncovered lodge-nights at ONE lodge (#2917) — the shape a single-lodge
 * club produces, and what these totals assertions have always meant. Real rows,
 * not `Array.from({ length: n })`: the rows carry a lodge and an active flag the
 * tile can read, so a bare-length stand-in would no longer model the real result.
 */
function uncoveredLodgeNights(count: number, lodgeId = "lodge-1") {
  return Array.from({ length: count }, (_unused, index) => ({
    date: `2026-07-${String(index + 1).padStart(2, "0")}`,
    lodgeId,
    lodgeName: `Lodge ${lodgeId}`,
    lodgeActive: true,
    bookingCount: 1,
    guestCount: 1,
  }));
}

function buildDeps(overrides?: Partial<StuckStateDashboardDependencies>) {
  const emails = emptyEmailResponses();
  const deps: StuckStateDashboardDependencies = {
    db: {
      paymentRecoveryOperation: {
        count: vi.fn(),
        // #4959: the named rows, read only for a finance and membership viewer.
        findMany: vi.fn().mockResolvedValue([]),
      },
      // #2576: active same-owner hosting-coverage incidents (the critical officer
      // card). Zero by default so every existing expectation is unchanged.
      hostingCoverageIncident: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
      },
      booking: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      groupBookingSettlement: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      groupBooking: { findMany: vi.fn().mockResolvedValue([]) },
      issueReport: {
        count: vi.fn().mockResolvedValue(0),
      },
    },
    loadEffectiveModuleFlags: vi.fn().mockResolvedValue(modulesOn),
    getXeroAdminHealthSnapshot: vi.fn().mockResolvedValue({
      unlinkedMembers: { count: 0, href: adminHref("members") },
      failedOperations: { count: 0, legacyCount: 0 },
      pendingOperations: { count: 0 },
      staleRunningOperations: { count: 0, thresholdMinutes: 30 },
      staleProcessingInboundEvents: { count: 0, thresholdMinutes: 30 },
      lastMembershipRefresh: {
        at: null,
        lastCronStatus: null,
        lastCronStartedAt: null,
      },
      missingInvoices: { count: 0 },
      refundsMissingCreditNotes: { count: 0, graceHours: 24 },
      contactGroupMismatches: { count: 0, resyncCount: 0, reviewByHandCount: 0, cacheReady: true },
      contactLinkMismatches: { count: 0, cacheReady: true },
      taxOverridePause: { count: 0 },
      apiBudget: {
        status: "healthy",
        usagePercent: 10,
        totalCalls: 10,
        failedCalls: 0,
      },
    }),
    getEmailDeliverabilityTelemetry: vi.fn().mockResolvedValue(emails.deliverability),
    getExhaustedEmailFailureReviewQueue: vi
      .fn()
      .mockResolvedValue(emails.exhaustedFailures),
    getAdminAlertDeliveryEscalations: vi
      .fn()
      .mockResolvedValue(emails.adminAlertDelivery),
    getTokenEmailRecoveryQueue: vi.fn().mockResolvedValue(emails.tokenRecovery),
    // #2716: members the club has no way to reach — the admin-visible half of
    // direct-parent-only email inheritance. Defaulted to "none", because the
    // dashboard suppresses a zero-count item and every other test here would
    // otherwise grow an extra row it says nothing about.
    getUnreachableMemberSummary: vi.fn().mockResolvedValue({
      total: 0,
      inheritanceUnresolved: 0,
      members: [],
    }),
    getWaitlistOfferEmailDeliveries: vi.fn().mockResolvedValue(new Map()),
    countUnconfirmedSchoolAttendeeLists: vi.fn().mockResolvedValue(0),
    countBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(0),
    listBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue([]),
    getBedAllocationDashboard: vi.fn().mockResolvedValue({
      unallocatedGuestNights: [],
      suggestedUnallocatedGuestNights: [],
      warnings: [],
    }),
    getUnassignedHutLeaderDates: vi.fn().mockResolvedValue([]),
    loadHutLeaderLookaheadDays: vi.fn().mockResolvedValue(14),
    // A single-lodge club unless a test says otherwise: the hut-leader tile's
    // unit and wording are keyed on the CLUB's active-lodge count (#2917
    // review), not on how many lodges its rows happen to span.
    countActiveLodges: vi.fn().mockResolvedValue(1),
    // #4162: the voided bank refund notes a person answers.
    countBankRefundVoidsToAnswer: vi.fn().mockResolvedValue(0),
    countCardRefundVoidsToAnswer: vi.fn().mockResolvedValue(0),
    countExhaustedCashSettlementAlerts: vi.fn().mockResolvedValue(0),
    listExhaustedCashSettlementAlerts: vi.fn().mockResolvedValue([]),
    listDeadCardRefundOperationIds: vi.fn().mockResolvedValue(new Set()),
    loadDetailFormat: vi.fn().mockResolvedValue(detailFormat),
    loadClubToday: vi.fn(async (now: Date) => now),
    // #4910: the nightly booking money check and the two credit faults; quiet by default.
    readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({ problem: null, checkedAt: null, summary: null }),
    listNegativeCreditBalances: vi.fn().mockResolvedValue([]),
    findOrphanedAppliedCredits: vi.fn().mockResolvedValue({ findings: [] }),
    listMoneyCheckBookings: vi.fn().mockResolvedValue([]),
    listMoneyCheckMembers: vi.fn().mockResolvedValue([]),
  };

  return {
    ...deps,
    ...overrides,
    db: {
      ...deps.db,
      ...overrides?.db,
      hostingCoverageIncident: {
        ...deps.db.hostingCoverageIncident,
        ...overrides?.db?.hostingCoverageIncident,
      },
      paymentRecoveryOperation: {
        ...deps.db.paymentRecoveryOperation,
        ...overrides?.db?.paymentRecoveryOperation,
      },
    },
  };
}

/** A stand-in for the club's money format and zone (#4959). */
const detailFormat = {
  cents: (cents: number) => `$${(cents / 100).toFixed(2)}`,
  instantDate: (instant: Date) => instant.toISOString().slice(0, 10),
};

describe("getStuckStateDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("aggregates payment, Xero, email, waitlist, bed allocation, and lodge stuck states", async () => {
    const paymentCount = vi
      .fn()
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(3);
    const waitlistBookings = [
      {
        id: "booking-expired",
        status: "WAITLIST_OFFERED",
        waitlistOfferedAt: new Date("2026-06-21T00:00:00.000Z"),
        waitlistOfferExpiresAt: new Date("2026-06-21T23:00:00.000Z"),
        noEmails: false,
        member: { email: "one@example.org" },
      },
      {
        id: "booking-current",
        status: "WAITLIST_OFFERED",
        waitlistOfferedAt: new Date("2026-06-21T00:00:00.000Z"),
        waitlistOfferExpiresAt: new Date("2026-06-23T00:00:00.000Z"),
        noEmails: false,
        member: { email: "two@example.org" },
      },
    ];
    const deps = buildDeps({
      db: {
        paymentRecoveryOperation: { count: paymentCount, findMany: vi.fn().mockResolvedValue([]) },
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(0),
          findMany: vi.fn().mockResolvedValue([]),
        },
        booking: {
          findMany: vi.fn().mockResolvedValue(waitlistBookings),
          // #1349 crash-window detector: cancelled bookings holding a captured
          // payment with no recorded refund, recovery op, or narrative event.
          count: vi.fn().mockResolvedValue(4),
        },
        groupBookingSettlement: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        groupBooking: { findMany: vi.fn().mockResolvedValue([]) },
        issueReport: {
          count: vi.fn().mockResolvedValue(17),
        },
      },
      getXeroAdminHealthSnapshot: vi.fn().mockResolvedValue({
        unlinkedMembers: { count: 0, href: adminHref("members") },
        failedOperations: { count: 6, legacyCount: 0 },
        pendingOperations: { count: 0 },
        staleRunningOperations: { count: 7, thresholdMinutes: 30 },
        staleProcessingInboundEvents: { count: 8, thresholdMinutes: 30 },
        lastMembershipRefresh: {
          at: null,
          lastCronStatus: null,
          lastCronStartedAt: null,
        },
        missingInvoices: { count: 9 },
        refundsMissingCreditNotes: { count: 10, graceHours: 24 },
        contactGroupMismatches: { count: 12, resyncCount: 12, reviewByHandCount: 0, cacheReady: true },
        contactLinkMismatches: { count: 11, cacheReady: true },
        taxOverridePause: { count: 3 },
        apiBudget: {
          status: "warning",
          usagePercent: 85,
          totalCalls: 850,
          failedCalls: 1,
        },
      }),
      getEmailDeliverabilityTelemetry: vi.fn().mockResolvedValue({
        summary: {
          activeCount: 4,
          bounceCount: 3,
          complaintCount: 1,
          eventsLast24h: 5,
        },
        suppressions: [],
      }),
      getExhaustedEmailFailureReviewQueue: vi.fn().mockResolvedValue({
        summary: {
          activeCount: 5,
          reviewedCount: 0,
          scannedCount: 5,
          maxAttempts: 3,
        },
        failures: [],
        recentlyReviewed: [],
      }),
      getAdminAlertDeliveryEscalations: vi.fn().mockResolvedValue({
        summary: {
          recentCount: 1,
          lookbackDays: 7,
        },
        escalations: [],
      }),
      getTokenEmailRecoveryQueue: vi.fn().mockResolvedValue({
        summary: {
          activeCount: 2,
          reissuedCount: 0,
          scannedCount: 2,
        },
        failures: [],
        recentlyReissued: [],
      }),
      getWaitlistOfferEmailDeliveries: vi.fn().mockResolvedValue(
        new Map([
          ["booking-expired", { needsOperatorAction: true }],
          ["booking-current", { needsOperatorAction: false }],
        ]),
      ),
      getBedAllocationDashboard: vi.fn().mockResolvedValue({
        unallocatedGuestNights: Array.from({ length: 13 }),
        suggestedUnallocatedGuestNights: Array.from({ length: 14 }),
        warnings: Array.from({ length: 15 }),
      }),
      getUnassignedHutLeaderDates: vi
        .fn()
        .mockResolvedValue(uncoveredLodgeNights(16)),
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(dashboard.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "payment-recovery-exhausted",
          severity: "critical",
          owner: "Finance",
          count: 2,
        }),
        // #1349 (F2): CANCELLED bookings whose captured payment shows no
        // recorded refund, no recovery operation, and no cancellation
        // narrative — the crash-window signature that previously fired nothing.
        expect.objectContaining({
          id: "payment-cancelled-refund-unrecorded",
          severity: "critical",
          owner: "Finance",
          count: 4,
        }),
        expect.objectContaining({
          id: "xero-refunds-missing-credit-notes",
          severity: "critical",
          owner: "Finance",
          count: 10,
        }),
        // #5208: Xero changed the GST sent on invoices; the overrides are paused.
        expect.objectContaining({
          id: "xero-tax-overrides-paused",
          severity: "critical",
          owner: "Finance",
          count: 3,
          summary: "Xero changed the GST on 3 invoices and credit notes after the app sent it. Until someone in finance checks them and resumes, "
            + "new invoices and credit notes go to Xero without the club's own GST figures and Xero works the GST out itself.",
        }),
        expect.objectContaining({
          id: "email-token-recovery",
          severity: "critical",
          owner: "Admin",
          count: 2,
        }),
        expect.objectContaining({
          id: "waitlist-offer-email-failures",
          severity: "critical",
          owner: "Admin",
          count: 1,
          summary: expect.stringContaining("or may already have arrived"),
        }),
        expect.objectContaining({
          id: "bed-allocation-unplaceable",
          severity: "critical",
          owner: "Lodge",
          count: 14,
        }),
        expect.objectContaining({
          id: "lodge-unassigned-hut-leaders",
          severity: "warning",
          owner: "Lodge",
          count: 16,
        }),
      ]),
    );
    expect(
      dashboard.domains.find((domain) => domain.domain === "waitlist"),
    ).toMatchObject({
      count: 2,
      itemCount: 2,
      highestSeverity: "critical",
    });
    expect(dashboard.totals.itemCount).toBeGreaterThan(10);
    expect(dashboard.totals.critical).toBeGreaterThan(0);
    expect(deps.getUnassignedHutLeaderDates).toHaveBeenCalledWith({
      lookAheadDays: 14,
      scope: { kind: "all" },
    });
  });

  it("uses configured hut-leader lookahead for lodge stuck-state counts", async () => {
    const getUnassignedHutLeaderDates = vi
      .fn()
      .mockResolvedValue(uncoveredLodgeNights(3));
    const deps = buildDeps({
      loadHutLeaderLookaheadDays: vi.fn().mockResolvedValue(21),
      getUnassignedHutLeaderDates,
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(getUnassignedHutLeaderDates).toHaveBeenCalledWith({
      lookAheadDays: 21,
      scope: { kind: "all" },
    });
    expect(
      dashboard.items.find((item) => item.id === "lodge-unassigned-hut-leaders"),
    ).toMatchObject({
      // Title and summary must name the SAME unit: a heading saying "dates"
      // over a count of lodge-nights is the conflation #2917 removes.
      title: "Unassigned hut leader lodge dates",
      count: 3,
      summary:
        "3 upcoming lodge dates in the next 21 days with guests have no hut leader who counts.",
    });
  });

  it("counts uncovered LODGE-nights and says so on a multi-lodge club (#2917)", async () => {
    // Two lodges uncovered on the same two nights: four lodge-nights of work,
    // which the tile must not collapse to two dates.
    const getUnassignedHutLeaderDates = vi.fn().mockResolvedValue([
      ...uncoveredLodgeNights(2, "lodge-1"),
      ...uncoveredLodgeNights(2, "lodge-2"),
    ]);
    const deps = buildDeps({
      loadHutLeaderLookaheadDays: vi.fn().mockResolvedValue(21),
      getUnassignedHutLeaderDates,
      countActiveLodges: vi.fn().mockResolvedValue(2),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.find((item) => item.id === "lodge-unassigned-hut-leaders"),
    ).toMatchObject({
      title: "Unassigned hut leader lodge-nights",
      count: 4,
      summary:
        "4 upcoming lodge-nights in the next 21 days with guests have no hut leader who counts.",
    });
  });

  it("USES THE LODGE-NIGHT UNIT ON A MULTI-LODGE CLUB WHOSE ROWS ALL SIT AT ONE LODGE (#2917)", async () => {
    // Three active lodges, two of them covered for the whole lookahead. Keying
    // the unit on the rows would call these two rows "lodge dates" today and
    // "lodge-nights" tomorrow, for the same tile on the same club (#2917 review).
    const deps = buildDeps({
      loadHutLeaderLookaheadDays: vi.fn().mockResolvedValue(21),
      getUnassignedHutLeaderDates: vi
        .fn()
        .mockResolvedValue(uncoveredLodgeNights(2, "lodge-1")),
      countActiveLodges: vi.fn().mockResolvedValue(3),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.find((item) => item.id === "lodge-unassigned-hut-leaders"),
    ).toMatchObject({
      title: "Unassigned hut leader lodge-nights",
      count: 2,
      summary:
        "2 upcoming lodge-nights in the next 21 days with guests have no hut leader who counts.",
    });
  });

  // #4104 (ops 7, concurrency C): a card refund raised dead is PENDING with its
  // attempts spent. It is exhausted - a person's - never an overdue queue.
  it("MUTATION: counts a dead PENDING row as exhausted, never as overdue (#4104)", async () => {
    const deps = buildDeps({});
    vi.mocked(deps.db.paymentRecoveryOperation.count).mockResolvedValue(0);
    await getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z") });
    const wheres = vi.mocked(deps.db.paymentRecoveryOperation.count).mock.calls.map((call) => (call[0] as { where: Record<string, unknown> }).where);
    expect(wheres).toContainEqual({ status: { in: ["PENDING", "FAILED"] }, attempts: { gte: 5 } });
    expect(wheres).toContainEqual(expect.objectContaining({ status: "PENDING", attempts: { lt: 5 } }));
  });

  // #2550: the admin-dashboard half of the placeholder-naming feature. Both
  // cases below are acceptance criteria, not incidental coverage — the tile is
  // what an admin sees, and "naming all guests clears the flag" is the whole
  // point of the zero case.
  it("flags upcoming bookings that still carry placeholder guest names (#2550)", async () => {
    const deps = buildDeps({
      countBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(3),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);
    const now = new Date("2026-06-22T00:00:00.000Z");

    const dashboard = await getStuckStateDashboard({ deps, now });

    expect(deps.countBookingsWithUnnamedPlaceholderGuests).toHaveBeenCalledWith(
      now,
    );
    const item = dashboard.items.find(
      (candidate) => candidate.id === "booking-unnamed-placeholder-guests",
    );
    expect(item).toMatchObject({
      domain: "booking",
      title: "Bookings with unnamed guests",
      // Visibility only — the owner decision on #2550 is that an unnamed party
      // is never blocked, so this may never escalate to critical.
      severity: "warning",
      owner: "Admin",
      count: 3,
      // #4959: the card names its bookings on this page.
      href: adminAnchorHref("stuck-states", "booking-unnamed-placeholder-guests"),
    });
    expect(item?.summary).toContain("3 upcoming bookings still list");
    // The copy must not promise a chase for every row: a school list confirmed
    // with its placeholder names, and a booking still held for approval, are
    // both counted here and emailed by nobody.
    expect(item?.summary).not.toMatch(/The booker is reminded automatically/);
    expect(item?.summary).toContain("some rows are not");
    expect(item?.summary).toContain("never held up");
  });

  it("clears the unnamed-guest flag once every guest has a real name (#2550)", async () => {
    const deps = buildDeps({
      countBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(0),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.find(
        (candidate) => candidate.id === "booking-unnamed-placeholder-guests",
      ),
    ).toBeUndefined();
  });

  it("uses the singular voice for a single unnamed-guest booking (#2550)", async () => {
    const deps = buildDeps({
      countBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(1),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.find(
        (candidate) => candidate.id === "booking-unnamed-placeholder-guests",
      )?.summary,
    ).toContain("1 upcoming booking still lists");
  });

  it("does not query disabled module-specific surfaces", async () => {
    const deps = buildDeps({
      loadEffectiveModuleFlags: vi.fn().mockResolvedValue({
        ...modulesOn,
        xeroIntegration: false,
        waitlist: false,
        bedAllocation: false,
      }),
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(deps.getXeroAdminHealthSnapshot).not.toHaveBeenCalled();
    expect(deps.db.booking.findMany).not.toHaveBeenCalled();
    expect(deps.getBedAllocationDashboard).not.toHaveBeenCalled();
    expect(dashboard.items).toEqual([]);
  });

  it("surfaces settled group cancellations whose refund plan has not executed (#1351)", async () => {
    const settlementFindMany = vi.fn(
      async (args: { where?: { status?: unknown } }) => {
        // The #1351 detector queries SUCCEEDED settlements under CANCELLED
        // groups; the stale-settlement tile queries PENDING/FAILED ones.
        if (args?.where?.status === "SUCCEEDED") {
          return [
            { status: "SUCCEEDED", stripePaymentIntentId: "pi_card", refundPlan: { "child-1": 4500 } },
            { status: "SUCCEEDED", stripePaymentIntentId: "pi_card", refundPlan: { perChildRefunds: { "child-2": 900 } } },
            { status: "SUCCEEDED", stripePaymentIntentId: null, refundPlan: { "child-3": 4500 } }, // bank: no card refund to make (#5993)
            { status: "SUCCEEDED", stripePaymentIntentId: null, refundPlan: {} }, // bank child with extra invoices (#5993)
            { status: "SUCCEEDED", stripePaymentIntentId: "pi_card", refundPlan: null }, // no plan -> refund executed or never due
          ];
        }
        return [];
      },
    );
    const deps = buildDeps({
      db: {
        paymentRecoveryOperation: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
        // #2576: active same-owner hosting-coverage incidents. Zero, so this
        // suite's expectations are unchanged.
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(0),
          findMany: vi.fn().mockResolvedValue([]),
        },
        booking: {
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
        },
        groupBookingSettlement: { findMany: settlementFindMany },
        groupBooking: { findMany: vi.fn().mockResolvedValue([]) },
        issueReport: { count: vi.fn().mockResolvedValue(0) },
      },
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(settlementFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: "SUCCEEDED",
          groupBooking: { status: "CANCELLED" },
        },
        select: { refundPlan: true, status: true, stripePaymentIntentId: true },
      }),
    );
    expect(
      dashboard.items.find(
        (item) => item.id === "payment-group-settlement-refund-unexecuted",
      ),
    ).toMatchObject({
      severity: "critical",
      owner: "Finance",
      count: 2,
    });
  });

  it("scopes the cancelled-with-unrecorded-refund detector to the crash-window signature (#1349)", async () => {
    const bookingCount = vi.fn().mockResolvedValue(1);
    const deps = buildDeps({
      db: {
        paymentRecoveryOperation: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
        // #2576: active same-owner hosting-coverage incidents. Zero, so this
        // suite's expectations are unchanged.
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(0),
          findMany: vi.fn().mockResolvedValue([]),
        },
        booking: {
          findMany: vi.fn().mockResolvedValue([]),
          count: bookingCount,
        },
        groupBookingSettlement: { findMany: vi.fn().mockResolvedValue([]) },
        groupBooking: { findMany: vi.fn().mockResolvedValue([]) },
        issueReport: { count: vi.fn().mockResolvedValue(0) },
      },
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    // A flagged booking is CANCELLED with a fully captured, unrefunded
    // payment and shows NO refund-recovery operation and NO cancellation
    // narrative event — deliberate zero-refund cancels (which write their
    // CANCELLED BookingEvent), refunded cancels (refundedAmountCents > 0),
    // and #1349 in-transaction enqueues (recovery op exists) are all excluded.
    //
    // #2262 L1: the two manual-settlement admin markers are CANCELLED events
    // that cancel nothing, so the "no cancellation event" leg must ignore them
    // — otherwise a marker would blind the detector to a genuinely crashed
    // cancel. The OR keeps NULL-reason genuine cancel events counted (a bare
    // notIn drops NULLs under SQL three-valued logic).
    expect(bookingCount).toHaveBeenCalledWith({
      where: {
        status: "CANCELLED",
        deletedAt: null,
        // 90-day lookback from `now`.
        updatedAt: { gte: new Date("2026-03-24T00:00:00.000Z") },
        payment: {
          is: {
            status: "SUCCEEDED",
            refundedAmountCents: 0,
            amountCents: { gt: 0 },
          },
        },
        paymentRecoveryOperations: {
          none: { type: "REFUND_BOOKING_MODIFICATION" },
        },
        events: {
          none: {
            type: "CANCELLED",
            OR: [
              { reason: null },
              {
                reason: {
                  notIn: [
                    MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON,
                    MANUAL_SETTLEMENT_CONFLICT_EVENT_REASON,
                    // #3638: the second-instrument conflict marker.
                    SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_REASON,
                    // #3979: the bank-transfer settlement-figure marker.
                    IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON,
                    // #5561: the same marker for a note that stopped counting.
                    IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
                    // #5561: the same marker once the recheck closed it.
                    IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
                    // #5289 F: a kept settle's floor alert marker.
                    IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON,
                    // ALP-1131: the officers' notice of money the app could not place, no cancel.
                    IB_LATE_CASH_UNPROVED_EVENT_REASON,
                    // ALP-1136: the same notice for money resting on a task closed as raised in error, no cancel.
                    IB_LATE_CASH_CLOSED_TASK_EVENT_REASON,
                    // ALP-1245: the same notice for money left off the refund list beside a refund only its note records, no cancel.
                    IB_LATE_CASH_NOTE_REFUND_EVENT_REASON,
                    BANK_REFUND_HELD_EVENT_REASON,
                    BANK_REFUND_TO_CHECK_EVENT_REASON,
                    // #3672: the group payer-switch marker.
                    GROUP_JOINER_PAYS_OWN_EVENT_REASON,
                  ],
                },
              },
            ],
          },
        },
      },
    });
    expect(
      dashboard.items.find(
        (item) => item.id === "payment-cancelled-refund-unrecorded",
      ),
    ).toMatchObject({
      severity: "critical",
      owner: "Finance",
      count: 1,
    });
  });

  it("gives Booking Officers direct rows for unresolved hosting incidents (#2576)", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "incident-1",
        cause: "SYSTEM_CHANGE",
        openedAt: new Date("2026-06-20T00:00:00.000Z"),
        evidence: { affectedNights: ["2026-08-02", "2026-08-03"] },
        booking: {
          id: "booking-12345678",
          checkIn: new Date("2026-08-02T00:00:00.000Z"),
          checkOut: new Date("2026-08-04T00:00:00.000Z"),
          member: { firstName: "Aroha", lastName: "Ngata" },
          lodge: { name: "Ruapehu Lodge" },
        },
      },
    ]);
    const deps = buildDeps({
      db: {
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(1),
          findMany,
        },
      } as never,
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
      // #2823: the booking-owner detail rows are membership-roll surface, so a
      // caller must hold membership:view to receive them. This suite asserts the
      // full-detail shape, so it acts as such a caller.
      viewerCanViewMembership: true,
    });

    const item = dashboard.items.find(
      (candidate) => candidate.id === "booking-hosting-coverage-incidents",
    );
    expect(item).toMatchObject({
      severity: "critical",
      owner: "Booking Officer",
      count: 1,
      href: `${adminHref("bookings")}#hosting-coverage-incidents`,
      details: [
        expect.objectContaining({
          id: "incident-1",
          href: "/bookings/booking-12345678",
        }),
      ],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { resolvedAt: null },
        orderBy: [{ openedAt: "asc" }, { id: "asc" }],
        take: 50,
      }),
    );
  });

  /**
   * #2716. Narrowing email inheritance to the direct parent has an accepted
   * cost: where a middle generation has no address, the descendant inherits
   * nobody. The owner accepted that on the condition that it is VISIBLE — a gap
   * somebody can see beats a message going somewhere nobody chose — so this item
   * is part of the decision rather than a nicety beside it.
   */
  it("surfaces members with no reachable email address, and links to the filtered list", async () => {
    const deps = buildDeps({
      getUnreachableMemberSummary: vi.fn().mockResolvedValue({
        total: 3,
        inheritanceUnresolved: 2,
        members: [
          { id: "m-1", name: "Sam Young", reason: "inheritance-unresolved" },
          { id: "m-2", name: "Ana Reid", reason: "placeholder-address" },
        ],
      }),
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
      // #2823: the named member rows are the membership roll, gated on
      // membership:view. This assertion is about the full-detail view.
      viewerCanViewMembership: true,
    });

    const item = dashboard.items.find(
      (candidate) => candidate.id === "email-unreachable-members",
    );
    expect(item).toMatchObject({
      domain: "email",
      // WARNING, not critical: nothing is stuck or corrupt, the club simply has
      // no way to reach these members, and the remedy is to ask a person for an
      // address rather than to repair a record.
      severity: "warning",
      owner: "Admin",
      count: 3,
      href: `${adminHref("members")}?contactability=unreachable`,
    });
    // The count splits by reason, because "waiting on a parent's address" and
    // "we never had an address" are different jobs and an admin who cannot tell
    // them apart works the wrong one first.
    expect(item?.summary).toMatch(/2 of them waiting on a parent's address/);
    expect(item?.details).toEqual([
      expect.objectContaining({ id: "m-1", href: servedAdminPathname("/admin/members/m-1") }),
      expect.objectContaining({ id: "m-2", href: servedAdminPathname("/admin/members/m-2") }),
    ]);
  });

  it("says nothing when every member is reachable", async () => {
    const dashboard = await getStuckStateDashboard({
      deps: buildDeps(),
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.some(
        (candidate) => candidate.id === "email-unreachable-members",
      ),
    ).toBe(false);
  });

  /**
   * #2823. The stuck-state dashboard is a `support`-area surface, so a
   * support-only admin without membership:view can reach it. The named member
   * rows and booking-owner rows are membership-roll detail and must be dropped
   * for such a caller — while the count and the card-level link stay, so support
   * still sees a problem exists and can hand it on. Fail closed: the default
   * (nobody passed the flag) is no names.
   */
  it("drops the unreachable-member names without membership:view, keeping the count and link (#2823)", async () => {
    const deps = buildDeps({
      getUnreachableMemberSummary: vi.fn().mockResolvedValue({
        total: 3,
        inheritanceUnresolved: 2,
        members: [
          { id: "m-1", name: "Sam Young", reason: "inheritance-unresolved" },
          { id: "m-2", name: "Ana Reid", reason: "placeholder-address" },
        ],
      }),
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
      viewerCanViewMembership: false,
    });

    const item = dashboard.items.find(
      (candidate) => candidate.id === "email-unreachable-members",
    );
    // The signal itself is untouched: count and card-level link both remain.
    expect(item).toMatchObject({
      count: 3,
      href: `${adminHref("members")}?contactability=unreachable`,
    });
    // But no member name, id, or deep link is surfaced.
    expect(item?.details).toBeUndefined();
  });

  it("drops the hosting-coverage booking-owner rows without membership:view, keeping the count and link (#2823)", async () => {
    const deps = buildDeps({
      db: {
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(1),
          findMany: vi.fn().mockResolvedValue([
            {
              id: "incident-1",
              cause: "SYSTEM_CHANGE",
              openedAt: new Date("2026-06-20T00:00:00.000Z"),
              evidence: { affectedNights: ["2026-08-02", "2026-08-03"] },
              booking: {
                id: "booking-12345678",
                checkIn: new Date("2026-08-02T00:00:00.000Z"),
                checkOut: new Date("2026-08-04T00:00:00.000Z"),
                member: { firstName: "Aroha", lastName: "Ngata" },
                lodge: { name: "Ruapehu Lodge" },
              },
            },
          ]),
        },
      } as never,
    });

    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
      viewerCanViewMembership: false,
    });

    const item = dashboard.items.find(
      (candidate) => candidate.id === "booking-hosting-coverage-incidents",
    );
    expect(item).toMatchObject({
      count: 1,
      href: `${adminHref("bookings")}#hosting-coverage-incidents`,
    });
    expect(item?.details).toBeUndefined();
  });

  it("fails closed to no names when membership:view is not passed at all (#2823)", async () => {
    const deps = buildDeps({
      getUnreachableMemberSummary: vi.fn().mockResolvedValue({
        total: 1,
        inheritanceUnresolved: 0,
        members: [
          { id: "m-9", name: "Kim Tui", reason: "placeholder-address" },
        ],
      }),
      db: {
        hostingCoverageIncident: {
          count: vi.fn().mockResolvedValue(1),
          findMany: vi.fn().mockResolvedValue([
            {
              id: "incident-9",
              cause: "OFFICER_OVERRIDE",
              openedAt: new Date("2026-06-20T00:00:00.000Z"),
              evidence: { affectedNights: ["2026-08-02"] },
              booking: {
                id: "booking-99999999",
                checkIn: new Date("2026-08-02T00:00:00.000Z"),
                checkOut: new Date("2026-08-03T00:00:00.000Z"),
                member: { firstName: "Jo", lastName: "Reta" },
                lodge: { name: "Ruapehu Lodge" },
              },
            },
          ]),
        },
      } as never,
    });

    // Deliberately omit viewerCanViewMembership entirely.
    const dashboard = await getStuckStateDashboard({
      deps,
      now: new Date("2026-06-22T00:00:00.000Z"),
    });

    expect(
      dashboard.items.find(
        (candidate) => candidate.id === "email-unreachable-members",
      )?.details,
    ).toBeUndefined();
    expect(
      dashboard.items.find(
        (candidate) => candidate.id === "booking-hosting-coverage-incidents",
      )?.details,
    ).toBeUndefined();
  });
});

describe("voided bank refund notes to answer (#4162)", () => {
  it("counts them under Xero, linking a finance viewer to the panel and anyone else to the Xero screen", async () => {
    const deps = buildDeps({ countBankRefundVoidsToAnswer: vi.fn().mockResolvedValue(2) });
    const finance = await getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z"), viewerCanViewFinance: true });
    expect(finance.items.find((item) => item.id === "xero-bank-refund-voids-to-answer")).toMatchObject({
      domain: "xero",
      owner: "Finance",
      count: 2,
      href: adminAnchorHref("stuck-states", "bank-refund-voids"),
      summary: expect.stringContaining("2 bank refunds had their Xero credit note voided"),
    });
    const support = await getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z") });
    expect(support.items.find((item) => item.id === "xero-bank-refund-voids-to-answer")?.href).toBe(adminHref("xero"));
  });
});

describe("voided card refund notes to answer (#6010)", () => {
  it("counts them under Xero, linking a finance viewer to the panel and anyone else to the Xero screen", async () => {
    const deps = buildDeps({ countCardRefundVoidsToAnswer: vi.fn().mockResolvedValue(1) });
    const finance = await getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z"), viewerCanViewFinance: true });
    expect(finance.items.find((item) => item.id === "xero-card-refund-voids-to-answer")).toMatchObject({
      domain: "xero",
      owner: "Finance",
      count: 1,
      href: adminAnchorHref("stuck-states", "card-refund-voids"),
      summary: expect.stringContaining("1 card refund note was voided or retired. The refunds stay recorded"),
    });
    const support = await getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z") });
    expect(support.items.find((item) => item.id === "xero-card-refund-voids-to-answer")?.href).toBe(adminHref("xero"));
  });
});

describe("Xero contact mismatch items (#5234)", () => {
  async function dashboardWith(
    overrides: Partial<Awaited<ReturnType<StuckStateDashboardDependencies["getXeroAdminHealthSnapshot"]>>>,
  ) {
    const deps = buildDeps();
    const base = await deps.getXeroAdminHealthSnapshot();
    vi.mocked(deps.getXeroAdminHealthSnapshot).mockResolvedValue({ ...base, ...overrides });
    return getStuckStateDashboard({ deps, now: new Date("2026-06-22T00:00:00.000Z") });
  }

  it("keeps an information-only group entry in the count and says it is reviewed by hand, not repaired", async () => {
    const dashboard = await dashboardWith({
      contactGroupMismatches: { count: 1, resyncCount: 0, reviewByHandCount: 1, cacheReady: true },
    });
    const item = dashboard.items.find((entry) => entry.id === "xero-contact-group-mismatches");
    expect(item).toMatchObject({ count: 1, href: `${adminHref("xero")}?section=contactGroupMismatches` });
    expect(item?.summary).toContain("1 to review by hand");
    expect(item?.summary).toContain("the re-sync never changes them");
    expect(item?.summary).not.toContain("to re-sync");
    expect(item?.summary).not.toMatch(/repair/i);
  });

  it("splits a mixed group count into entries to re-sync and entries to review by hand", async () => {
    const dashboard = await dashboardWith({
      contactGroupMismatches: { count: 3, resyncCount: 2, reviewByHandCount: 1, cacheReady: true },
    });
    const item = dashboard.items.find((entry) => entry.id === "xero-contact-group-mismatches");
    expect(item?.count).toBe(3);
    expect(item?.summary).toContain("2 to re-sync, 1 to review by hand");
  });

  it("links contact link mismatches to their own section", async () => {
    const dashboard = await dashboardWith({ contactLinkMismatches: { count: 2, cacheReady: true } });
    expect(dashboard.items.find((entry) => entry.id === "xero-contact-link-mismatches")?.href).toBe(
      `${adminHref("xero")}?section=contactLinkMismatches`,
    );
  });
});

it("keeps exhausted settlement figure alerts visible for finance", async () => {
  const deps = buildDeps({ countExhaustedCashSettlementAlerts: vi.fn().mockResolvedValue(1) });
  const result = await getStuckStateDashboard({ deps });
  expect(result.items).toContainEqual(expect.objectContaining({
    id: "payment-settlement-alert-undelivered", count: 1, severity: "critical", href: adminHref("payments"),
  }));
});

/**
 * #4962: the Stuck States headline as an officer work queue count. Asked for on
 * every admin navigation, so one scan is shared for a minute.
 */
describe("getStuckStateAffectedCount", () => {
  const now = new Date("2026-07-01T00:00:00.000Z");
  const later = (ms: number) => new Date(now.getTime() + ms);

  beforeEach(() => {
    vi.clearAllMocks();
    resetStuckStateAffectedCountCache();
  });

  function depsWithStuckPayments(count: number) {
    return buildDeps({
      db: {
        paymentRecoveryOperation: { count: vi.fn().mockResolvedValue(count) },
      } as unknown as StuckStateDashboardDependencies["db"],
    });
  }

  it("is the headline the Stuck States page leads with", async () => {
    const deps = depsWithStuckPayments(2);
    const dashboard = await getStuckStateDashboard({ deps, now });

    expect(dashboard.totals.affectedCount).toBeGreaterThan(0);
    expect(await getStuckStateAffectedCount({ deps, now })).toBe(
      dashboard.totals.affectedCount,
    );
  });

  it("shares one scan within the minute and scans again after it", async () => {
    const deps = depsWithStuckPayments(2);
    const scans = () => vi.mocked(deps.loadEffectiveModuleFlags).mock.calls.length;

    const first = await getStuckStateAffectedCount({ deps, now });
    expect(scans()).toBe(1);
    expect(
      await getStuckStateAffectedCount({
        deps,
        now: later(STUCK_STATE_AFFECTED_COUNT_TTL_MS - 1),
      }),
    ).toBe(first);
    expect(scans()).toBe(1);

    await getStuckStateAffectedCount({
      deps,
      now: later(STUCK_STATE_AFFECTED_COUNT_TTL_MS),
    });
    expect(scans()).toBe(2);
  });

  it("does not keep a failed scan, so the next request tries again", async () => {
    const deps = depsWithStuckPayments(2);
    vi.mocked(deps.loadEffectiveModuleFlags).mockRejectedValueOnce(
      new Error("connection reset"),
    );

    await expect(getStuckStateAffectedCount({ deps, now })).rejects.toThrow(
      "connection reset",
    );
    await expect(getStuckStateAffectedCount({ deps, now })).resolves.toBeGreaterThan(0);
  });
});

/**
 * #4959: the eight signals that name their bookings. A finance and membership
 * viewer gets up to STUCK_STATE_DETAIL_ROW_CAP rows each, read with the very
 * where the count reads; anyone else gets the count and the card link only.
 */
describe("named rows behind the stuck-state signals (#4959)", () => {
  const NOW = new Date("2026-06-22T00:00:00.000Z");
  const PAYMENT_ROW_SIGNALS = [
    "payment-group-settlement-refund-unexecuted",
    "payment-cancelled-refund-unrecorded",
    "payment-recovery-exhausted",
    "payment-recovery-stale-processing",
    "payment-group-settlement-stale",
    "payment-recovery-overdue-pending",
    "payment-settlement-alert-undelivered",
  ];

  function owned(id: string) {
    return { id, member: { firstName: "Aroha", lastName: "Ngata" }, organisation: null };
  }

  type Where = Record<string, unknown>;
  /** Which recovery signal a where reads, by the shape each builder gives it. */
  function recoverySignal(where: Where) {
    if (where.status === "PROCESSING") return "stale";
    if (where.status === "PENDING") return "overdue";
    return "exhausted";
  }

  /** ALP-1144: a group whose settle claimed two joiners' beds and recorded no settlement. */
  const CLAIMED_GROUP = {
    id: "group-claimed",
    organiserBooking: {
      ...owned("organiser-claimed"),
      checkIn: new Date("2026-07-20T00:00:00.000Z"),
      linkedBookings: [6_000, 1_500].map((finalPriceCents) => ({
        status: "CONFIRMED",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
        finalPriceCents,
        payment: null,
      })),
    },
  };

  /** Every payment signal live: `counts` per signal, rows minted up to `take`. */
  function paymentDeps(counts: { exhausted: number; stale: number; overdue: number; cancelled: number }) {
    const recoveryCount = vi.fn(async ({ where }: { where: Where }) => counts[recoverySignal(where)]);
    const recoveryFindMany = vi.fn(async ({ where, take }: { where: Where; take: number }) =>
      Array.from({ length: Math.min(take, counts[recoverySignal(where)]) }, (_unused, index) => ({
        id: `${recoverySignal(where)}-op-${index}`,
        type: "REFUND_BOOKING_MODIFICATION",
        amountCents: 12_345,
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
        booking: owned(`${recoverySignal(where)}-booking-${index}`),
      })),
    );
    const bookingCount = vi.fn().mockResolvedValue(counts.cancelled);
    const bookingFindMany = vi.fn(async (args: { where: Where; take?: number }) =>
      args.where.status === "CANCELLED"
        ? Array.from({ length: Math.min(args.take ?? 0, counts.cancelled) }, (_unused, index) => ({
            ...owned(`cancelled-booking-${index}`),
            updatedAt: new Date("2026-06-10T00:00:00.000Z"),
            lodge: { name: "Ruapehu Lodge" },
            payment: { amountCents: 40_000 },
          }))
        : [],
    );
    const settlementFindMany = vi.fn(async (args: { where: { status?: unknown } }) =>
      args.where.status === "SUCCEEDED"
        ? [
            { id: "settlement-planned", amountCents: 90_000, status: "SUCCEEDED", stripePaymentIntentId: "pi_card", refundPlan: { child: 4_500 }, groupBooking: { organiserBooking: owned("organiser-planned") } },
            { id: "settlement-bank", amountCents: 20_000, status: "SUCCEEDED", stripePaymentIntentId: null, refundPlan: { child: 4_500 }, groupBooking: { organiserBooking: owned("organiser-bank") } },
            { id: "settlement-done", amountCents: 10_000, status: "SUCCEEDED", stripePaymentIntentId: "pi_card", refundPlan: null, groupBooking: { organiserBooking: owned("organiser-done") } },
          ]
        : [
            {
              id: "settlement-stale",
              amountCents: 75_000,
              status: "PENDING",
              xeroInvoiceId: null,
              cardPaymentReusedAt: null,
              updatedAt: new Date("2026-05-01T00:00:00.000Z"),
              groupBooking: {
                status: "OPEN",
                organiserBooking: { ...owned("organiser-stale"), checkIn: new Date("2026-05-10T00:00:00.000Z"), linkedBookings: [] },
              },
            },
          ],
    );
    const deps = buildDeps({
      db: {
        paymentRecoveryOperation: { count: recoveryCount, findMany: recoveryFindMany },
        hostingCoverageIncident: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
        booking: { count: bookingCount, findMany: bookingFindMany },
        groupBookingSettlement: { findMany: settlementFindMany },
        groupBooking: { findMany: vi.fn().mockResolvedValue([CLAIMED_GROUP]) },
        issueReport: { count: vi.fn().mockResolvedValue(0) },
      },
      countExhaustedCashSettlementAlerts: vi.fn().mockResolvedValue(1),
      listExhaustedCashSettlementAlerts: vi.fn().mockResolvedValue([
        {
          id: "alert-1",
          createdAt: new Date("2026-06-15T00:00:00.000Z"),
          booking: { ...owned("alert-booking"), checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z") },
        },
      ]),
      listDeadCardRefundOperationIds: vi.fn().mockResolvedValue(new Set(["exhausted-op-0"])),
    });
    return { deps, recoveryCount, recoveryFindMany, bookingCount, bookingFindMany };
  }

  const ALL_SIGNALS = { exhausted: 60, stale: 2, overdue: 1, cancelled: 3 };

  it("names each payment signal's bookings for a finance and membership viewer, capped with the full count kept", async () => {
    const { deps } = paymentDeps(ALL_SIGNALS);
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewFinance: true, viewerCanViewMembership: true });
    const item = (id: string) => dashboard.items.find((candidate) => candidate.id === id);

    for (const id of PAYMENT_ROW_SIGNALS) {
      expect(item(id)?.details?.length, id).toBeGreaterThan(0);
      for (const detail of item(id)?.details ?? []) {
        expect(detail.title, id).toMatch(/ - Aroha Ngata$/);
        expect(detail.href, id).toMatch(/^\/bookings\//);
      }
    }
    // The cap: the count stays the whole total, so the page says "and 10 more".
    expect(item("payment-recovery-exhausted")).toMatchObject({ count: 60 });
    expect(item("payment-recovery-exhausted")?.details).toHaveLength(STUCK_STATE_DETAIL_ROW_CAP);
    expect(item("payment-cancelled-refund-unrecorded")?.details).toEqual([
      expect.objectContaining({
        id: "cancelled-booking-0",
        href: "/bookings/cancelled-booking-0",
        summary: "Ruapehu Lodge; $400.00 captured and not refunded; cancelled, last changed 2026-06-10.",
      }),
      expect.anything(),
      expect.anything(),
    ]);
    expect(item("payment-recovery-stale-processing")?.details?.[0]?.summary).toBe(
      "Card refund of $123.45, raised 2026-06-01.",
    );
    // Only the planned settlement counts and is named; its organiser is the owner.
    expect(item("payment-group-settlement-refund-unexecuted")).toMatchObject({
      count: 1,
      details: [expect.objectContaining({ id: "settlement-planned", href: "/bookings/organiser-planned" })],
    });
    expect(item("payment-group-settlement-stale")).toMatchObject({
      count: 2,
      details: [
        expect.objectContaining({
          id: "settlement-stale",
          href: "/bookings/organiser-stale",
          summary: "Group settlement of $750.00 unpaid since its reap deadline, 2026-05-03.",
        }),
        expect.objectContaining({
          id: "group-claimed",
          href: "/bookings/organiser-claimed",
          summary: "Beds worth $75.00 held for a group with no payment recorded, due for release since 2026-06-12.",
        }),
      ],
    });
    expect(item("payment-settlement-alert-undelivered")?.details).toEqual([
      expect.objectContaining({ id: "alert-1", href: "/bookings/alert-booking" }),
    ]);
    expect(deps.listExhaustedCashSettlementAlerts).toHaveBeenCalledWith(STUCK_STATE_DETAIL_ROW_CAP);
  });

  it("sends an exhausted card refund Stripe gave up on to its settle list, and no other row", async () => {
    const { deps } = paymentDeps(ALL_SIGNALS);
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewFinance: true, viewerCanViewMembership: true });
    const details = dashboard.items.find((item) => item.id === "payment-recovery-exhausted")?.details ?? [];
    expect(details[0]?.summary).toContain('Settle it under "Card refunds Stripe gave up on"');
    expect(details.slice(1).some((detail) => detail.summary.includes("Card refunds Stripe gave up on"))).toBe(false);
  });

  it("MUTATION: a given-up card refund the settle list leaves out names the written repair, and no other operation does (#5268)", async () => {
    const { deps, recoveryFindMany } = paymentDeps(ALL_SIGNALS);
    const exhausted = async () =>
      (await getStuckStateDashboard({ deps, now: NOW, viewerCanViewFinance: true, viewerCanViewMembership: true })).items.find(
        (item) => item.id === "payment-recovery-exhausted",
      )?.details ?? [];
    // Row 0 is on the settle list; the rest are card refunds it leaves out: nothing owed, no Stripe refund matched.
    const cardRefunds = await exhausted();
    expect(cardRefunds.length).toBeGreaterThan(1);
    expect(cardRefunds[0]?.summary).not.toContain(EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT);
    for (const detail of cardRefunds.slice(1)) {
      expect(detail.summary).toBe(`Card refund of $123.45, raised 2026-06-01. ${EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT}`);
    }
    // An operation that is not a card refund is nobody's repair here.
    const minted = recoveryFindMany.getMockImplementation();
    recoveryFindMany.mockImplementation(async (args) =>
      ((await minted?.(args)) ?? []).map((row) => ({ ...row, type: "CANCEL_PAYMENT_INTENT" })),
    );
    for (const detail of (await exhausted()).slice(1)) {
      expect(detail.summary).toBe("Cancel an unused card payment of $123.45, raised 2026-06-01.");
    }
  });

  it("MUTATION: reads each signal's rows with the very where its count reads", async () => {
    const { deps, recoveryCount, recoveryFindMany, bookingCount, bookingFindMany } = paymentDeps(ALL_SIGNALS);
    await getStuckStateDashboard({ deps, now: NOW, viewerCanViewFinance: true, viewerCanViewMembership: true });
    const countWheres = recoveryCount.mock.calls.map(([args]) => args.where);
    const rowWheres = recoveryFindMany.mock.calls.map(([args]) => args.where);
    expect(rowWheres).toHaveLength(3);
    expect(rowWheres).toEqual(expect.arrayContaining(countWheres));
    expect(countWheres).toEqual(expect.arrayContaining(rowWheres));
    const cancelledRows = bookingFindMany.mock.calls.find(([args]) => args.where.status === "CANCELLED");
    expect(cancelledRows?.[0].where).toEqual(bookingCount.mock.calls[0]?.[0].where);
    // Never the provider's detail: no error text, Stripe id or idempotency key.
    for (const [args] of recoveryFindMany.mock.calls) {
      expect(Object.keys((args as unknown as { select: object }).select).sort()).toEqual(
        ["amountCents", "booking", "createdAt", "id", "type"],
      );
    }
  });

  it.each([
    ["membership only", { viewerCanViewMembership: true }],
    ["finance only", { viewerCanViewFinance: true }],
    ["neither", {}],
  ])("keeps the payment counts and links but names nobody and reads no rows with %s", async (_label, flags) => {
    const { deps, recoveryFindMany, bookingFindMany } = paymentDeps(ALL_SIGNALS);
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, ...flags });
    for (const id of PAYMENT_ROW_SIGNALS) {
      const item = dashboard.items.find((candidate) => candidate.id === id);
      expect(item?.count, id).toBeGreaterThan(0);
      expect(item?.href, id).toBeTruthy();
      expect(item?.details, id).toBeUndefined();
    }
    expect(recoveryFindMany).not.toHaveBeenCalled();
    expect(bookingFindMany.mock.calls.some(([args]) => args.where.status === "CANCELLED")).toBe(false);
    expect(deps.listExhaustedCashSettlementAlerts).not.toHaveBeenCalled();
    expect(deps.listDeadCardRefundOperationIds).not.toHaveBeenCalled();
    expect(deps.loadDetailFormat).not.toHaveBeenCalled();
  });

  it("links each payment signal where its work is done, and none to System Health", async () => {
    const { deps } = paymentDeps(ALL_SIGNALS);
    const dashboard = await getStuckStateDashboard({ deps, now: NOW });
    const href = (id: string) => dashboard.items.find((item) => item.id === id)?.href;
    for (const id of [
      "payment-group-settlement-refund-unexecuted",
      "payment-cancelled-refund-unrecorded",
      "payment-recovery-exhausted",
      "payment-group-settlement-stale",
    ] as const) {
      expect(href(id)).toBe(adminAnchorHref("stuck-states", id));
    }
    expect(href("payment-recovery-stale-processing")).toBe(adminHref("background-jobs"));
    expect(href("payment-recovery-overdue-pending")).toBe(adminHref("background-jobs"));
    expect(href("payment-settlement-alert-undelivered")).toBe(adminHref("payments"));
    expect(dashboard.items.filter((item) => item.href === adminHref("health"))).toEqual([]);
  });

  function unnamedBooking(index: number) {
    return {
      ...owned(`unnamed-booking-${index}`),
      checkIn: new Date("2026-07-10T00:00:00.000Z"),
      lodge: { name: "Ruapehu Lodge" },
      unnamedGuestCount: 2,
    };
  }

  it("names the unnamed-guest bookings for a membership viewer from the list the count is the length of", async () => {
    const deps = buildDeps({
      listBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(
        Array.from({ length: 55 }, (_unused, index) => unnamedBooking(index)),
      ),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewMembership: true });
    const item = dashboard.items.find((candidate) => candidate.id === "booking-unnamed-placeholder-guests");
    expect(item?.count).toBe(55);
    expect(item?.details).toHaveLength(STUCK_STATE_DETAIL_ROW_CAP);
    expect(item?.details?.[0]).toMatchObject({
      id: "unnamed-booking-0",
      title: expect.stringMatching(/ - Aroha Ngata$/),
      summary: expect.stringContaining("2 unnamed guests"),
      href: "/bookings/unnamed-booking-0",
    });
    expect(deps.countBookingsWithUnnamedPlaceholderGuests).not.toHaveBeenCalled();
  });

  it("counts the unnamed-guest bookings without naming them for a viewer without membership:view", async () => {
    const deps = buildDeps({ countBookingsWithUnnamedPlaceholderGuests: vi.fn().mockResolvedValue(4) });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewFinance: true });
    const item = dashboard.items.find((candidate) => candidate.id === "booking-unnamed-placeholder-guests");
    expect(item).toMatchObject({ count: 4, href: adminAnchorHref("stuck-states", "booking-unnamed-placeholder-guests") });
    expect(item?.details).toBeUndefined();
    expect(deps.listBookingsWithUnnamedPlaceholderGuests).not.toHaveBeenCalled();
  });
});

describe("getStuckStateDashboard money check items (#4910)", () => {
  const NOW = new Date("2026-07-01T00:00:00.000Z");
  const CHECKED_AT = new Date("2026-06-30T17:30:04.000Z");

  /** What a nightly run stored: two drift classes, one known class, and a price check with one reason. */
  const censusSummary: BookingMoneyCensusSummary = {
    verdict: "GATE_CLOSED",
    bookingsChecked: 40,
    findings: 5,
    drift: 3,
    unacknowledgedClassInstances: 2,
    classes: [
      { class: "disagreement:CAPTURED", group: "disagreement", count: 2, bookingIds: ["booking-a", "booking-b"] },
      { class: "coverage:NO_LINES", group: "coverage", count: 1, bookingIds: ["booking-c"] },
      { class: "class:LEGACY_SHAPE", group: "class", count: 2, bookingIds: ["booking-d", "booking-gone"] },
    ],
    reconciliation: { totalBookings: 40, reconciled: 37, unreconciled: 3, byReason: { NO_SURVIVING_STRANDS: 3 } },
    alert: { newFindings: 0, sent: false, failed: false },
  };

  function named(id: string) {
    return { id, member: { firstName: "Aroha", lastName: "Ngata" }, organisation: null };
  }

  function moneyDeps(overrides?: Partial<StuckStateDashboardDependencies>) {
    const deps = buildDeps({
      readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({ problem: null, checkedAt: CHECKED_AT, summary: censusSummary }),
      listMoneyCheckBookings: vi.fn(async (ids: readonly string[]) => ids.filter((id) => id !== "booking-gone").map(named)),
      listMoneyCheckMembers: vi.fn(async (ids: readonly string[]) => ids.map((id) => ({ id, firstName: "Mere", lastName: "Parata" }))),
      ...overrides,
    });
    vi.mocked(deps.db.paymentRecoveryOperation.count).mockResolvedValue(0);
    return deps;
  }

  const item = (dashboard: Awaited<ReturnType<typeof getStuckStateDashboard>>, id: string) =>
    dashboard.items.find((candidate) => candidate.id === id);
  /** Who may read the named rows: membership view and finance view, both (`INV-PAY-156`). */
  const ROWS_VIEWER = { viewerCanViewMembership: true, viewerCanViewFinance: true };

  it("shows drift from the latest run as a critical Finance item with its classes, bookings and command", async () => {
    const dashboard = await getStuckStateDashboard({ deps: moneyDeps(), now: NOW, ...ROWS_VIEWER });

    const drift = item(dashboard, "payment-booking-money-census-drift");
    expect(drift).toMatchObject({
      domain: "payment",
      title: "Booking money records disagree",
      severity: "critical",
      owner: "Finance",
      count: 3,
    });
    expect(drift?.summary).toContain("CAPTURED disagreement (2), NO_LINES coverage gap (1)");
    expect(drift?.summary).toContain("2026-06-30");
    expect(drift?.summary).toContain("pnpm run booking-ledger:census");
    // The price check names no booking, so it is a sentence on this item, once.
    expect(drift?.summary).toContain("3 of 40 bookings");
    expect(drift?.details).toEqual([
      { id: "disagreement:CAPTURED:booking-a", title: expect.stringMatching(/ - Aroha Ngata$/), summary: "CAPTURED disagreement.", href: "/bookings/booking-a" },
      { id: "disagreement:CAPTURED:booking-b", title: expect.stringMatching(/ - Aroha Ngata$/), summary: "CAPTURED disagreement.", href: "/bookings/booking-b" },
      { id: "coverage:NO_LINES:booking-c", title: expect.stringMatching(/ - Aroha Ngata$/), summary: "NO_LINES coverage gap.", href: "/bookings/booking-c" },
    ]);
  });

  it("#5668: says what to do about a refund debt out of balance, and lists a booking holding one of each kind twice", async () => {
    const refundDebt = { class: "integrity:REFUND_PAYABLE_UNBALANCED", group: "integrity" as const, count: 1, bookingIds: ["booking-a"] };
    const deps = moneyDeps({ readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({ problem: null, checkedAt: CHECKED_AT,
      summary: { ...censusSummary, findings: 2, drift: 2, classes: [{ ...refundDebt, repairable: true }, { ...refundDebt, repairable: false }] } }) });
    const drift = item(await getStuckStateDashboard({ deps, now: NOW, ...ROWS_VIEWER }), "payment-booking-money-census-drift");

    expect(drift?.summary).toContain("REFUND_PAYABLE_UNBALANCED that can be repaired (1), REFUND_PAYABLE_UNBALANCED that needs a person (1). To repair: ");
    expect(drift?.summary).toContain(" Needs a person: ");
    expect(drift?.details?.map((row) => [row.id, row.summary])).toEqual([
      ["integrity:REFUND_PAYABLE_UNBALANCED:repairable:booking-a", "REFUND_PAYABLE_UNBALANCED that can be repaired."],
      ["integrity:REFUND_PAYABLE_UNBALANCED:person:booking-a", "REFUND_PAYABLE_UNBALANCED that needs a person."],
    ]);
  });

  it("shows known classes as information and not as an emergency", async () => {
    const dashboard = await getStuckStateDashboard({ deps: moneyDeps(), now: NOW, ...ROWS_VIEWER });

    const known = item(dashboard, "payment-booking-money-census-known");
    expect(known).toMatchObject({ severity: "info", owner: "Finance", count: 2 });
    expect(known?.summary).toContain("LEGACY_SHAPE (2)");
    expect(known?.summary).not.toContain("3 of 40 bookings");
    // A booking no longer on file keeps its row, by reference alone.
    expect(known?.details?.map((detail) => detail.href)).toEqual(["/bookings/booking-d", "/bookings/booking-gone"]);
    expect(known?.details?.[1].title).not.toContain(" - ");
    expect(dashboard.totals.critical).toBe(3);
    expect(dashboard.totals.info).toBe(2);
  });

  it("#6181: leaves out the known classes whose money is accounted for, and counts only what it lists", async () => {
    const accountedFor = [
      { class: "class:NOTHING_CAPTURED", group: "class" as const, count: 1, bookingIds: ["booking-e"] },
      { class: "class:REFUND_MIRROR_CREDIT_ALLOCATION", group: "class" as const, count: 7, bookingIds: ["booking-f"] },
    ];
    const withClasses = (classes: BookingMoneyCensusSummary["classes"], unacknowledgedClassInstances: number) =>
      moneyDeps({
        readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({
          problem: null,
          checkedAt: CHECKED_AT,
          summary: { ...censusSummary, findings: unacknowledgedClassInstances, drift: 0, unacknowledgedClassInstances, classes },
        }),
      });

    // Beside a class that does need the owner, only that one shows.
    const defect = { class: "class:KNOWN_DEFECT_HISTORY", group: "class" as const, count: 2, bookingIds: ["booking-d", "booking-g"] };
    const known = item(
      await getStuckStateDashboard({ deps: withClasses([...accountedFor, defect], 10), now: NOW, ...ROWS_VIEWER }),
      "payment-booking-money-census-known",
    );
    expect(known?.count).toBe(2);
    expect(known?.summary).toContain("counted 2 findings in known classes");
    expect(known?.summary).toContain("KNOWN_DEFECT_HISTORY (2)");
    expect(known?.summary).not.toMatch(/NOTHING_CAPTURED|REFUND_MIRROR_CREDIT_ALLOCATION/);
    expect(known?.details?.map((detail) => detail.href)).toEqual(["/bookings/booking-d", "/bookings/booking-g"]);

    // On their own they leave nothing to show, the price-check sentence included, and no name is looked up.
    const deps = withClasses(accountedFor, 8);
    expect((await getStuckStateDashboard({ deps, now: NOW, ...ROWS_VIEWER })).items).toEqual([]);
    expect(deps.listMoneyCheckBookings).not.toHaveBeenCalled();

    // A mismatch of the same name is drift, never a known class: it stays critical.
    const mismatch = { class: "disagreement:REFUNDED", group: "disagreement" as const, count: 1, bookingIds: ["booking-f"] };
    const drifted = withClasses([...accountedFor, mismatch], 8);
    vi.mocked(drifted.readLatestBookingMoneyCensusRun).mockResolvedValue({
      problem: null, checkedAt: CHECKED_AT,
      summary: { ...censusSummary, findings: 9, drift: 1, unacknowledgedClassInstances: 8, classes: [mismatch, ...accountedFor] },
    });
    const dashboard = await getStuckStateDashboard({ deps: drifted, now: NOW, ...ROWS_VIEWER });
    expect(item(dashboard, "payment-booking-money-census-drift")).toMatchObject({ severity: "critical", count: 1 });
    expect(item(dashboard, "payment-booking-money-census-known")).toBeUndefined();
  });

  it("leaves the known classes out of the sidebar's count: nothing in the app clears them", async () => {
    const deps = moneyDeps();
    const dashboard = await getStuckStateDashboard({ deps, now: NOW });

    // Three drift findings are work waiting; the two known-class instances are history.
    expect(item(dashboard, "payment-booking-money-census-known")?.count).toBe(2);
    expect(dashboard.totals.affectedCount).toBe(3);
    resetStuckStateAffectedCountCache();
    expect(await getStuckStateAffectedCount({ deps, now: NOW })).toBe(3);
    resetStuckStateAffectedCountCache();
  });

  it.each([
    ["membership view alone", { viewerCanViewMembership: true }],
    ["finance view alone", { viewerCanViewFinance: true }],
    ["neither view", {}],
  ])("keeps counts and classes but reads no name with %s (#2823, INV-PAY-156)", async (_case, viewer) => {
    const deps = moneyDeps({
      listNegativeCreditBalances: vi.fn().mockResolvedValue([{ memberId: "member-1", balanceCents: -500 }]),
      findOrphanedAppliedCredits: vi.fn().mockResolvedValue({ findings: [{ bookingId: "booking-o", appliedCreditCents: 4_000 }] }),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, ...viewer });

    for (const id of [
      "payment-booking-money-census-drift",
      "payment-booking-money-census-known",
      "payment-negative-credit-balances",
      "payment-orphaned-applied-credit",
    ]) {
      expect(item(dashboard, id)?.count).toBeGreaterThan(0);
      expect(item(dashboard, id)?.details).toBeUndefined();
    }
    expect(item(dashboard, "payment-booking-money-census-drift")?.summary).toContain("CAPTURED disagreement (2)");
    expect(deps.listMoneyCheckBookings).not.toHaveBeenCalled();
    expect(deps.listMoneyCheckMembers).not.toHaveBeenCalled();
    // No name, and no member's amount either.
    expect(JSON.stringify(dashboard)).not.toMatch(/Aroha|Mere|\$5\.00|\$40\.00/);
  });

  it("says the check did not run when its latest run failed or went stale, beside its last good findings", async () => {
    const deps = moneyDeps({
      readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({
        problem: "Its latest run failed.",
        checkedAt: CHECKED_AT,
        summary: censusSummary,
      }),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW });

    const notRun = item(dashboard, "payment-booking-money-census-not-run");
    expect(notRun).toMatchObject({
      domain: "payment",
      title: "Money check did not run",
      severity: "warning",
      count: 1,
      href: adminHref("background-jobs"),
    });
    expect(notRun?.summary).toContain("Its latest run failed.");
    expect(notRun?.summary).toContain("last good run on 2026-06-30");
    expect(deps.readLatestBookingMoneyCensusRun).toHaveBeenCalledWith(NOW);
    // The last good run's findings stay on the page.
    expect(item(dashboard, "payment-booking-money-census-drift")?.count).toBe(3);
  });

  it("says so when the check has a problem and no good run to report from", async () => {
    const deps = moneyDeps({
      readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({ problem: "Its latest run failed.", checkedAt: null, summary: null }),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW });

    expect(item(dashboard, "payment-booking-money-census-not-run")?.summary).toContain("no good run to report from");
    expect(item(dashboard, "payment-booking-money-census-drift")).toBeUndefined();
  });

  it("shows nothing for a clean run of a consistent database", async () => {
    const clean: BookingMoneyCensusSummary = {
      ...censusSummary,
      verdict: "GATE_OPEN",
      findings: 0,
      drift: 0,
      unacknowledgedClassInstances: 0,
      classes: [],
      reconciliation: { totalBookings: 40, reconciled: 40, unreconciled: 0, byReason: {} },
    };
    const deps = moneyDeps({
      readLatestBookingMoneyCensusRun: vi.fn().mockResolvedValue({ problem: null, checkedAt: CHECKED_AT, summary: clean }),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewMembership: true, viewerCanViewFinance: true });

    expect(dashboard.items).toEqual([]);
    expect(dashboard.totals.affectedCount).toBe(0);
    // Nothing to print, so no name is looked up.
    expect(deps.listMoneyCheckBookings).not.toHaveBeenCalled();
    expect(deps.listMoneyCheckMembers).not.toHaveBeenCalled();
  });

  it("lists members with negative credit, with each balance", async () => {
    const balances = [
      { memberId: "member-1", balanceCents: -2_500 },
      { memberId: "member-2", balanceCents: -100 },
    ];
    const deps = moneyDeps({ listNegativeCreditBalances: vi.fn().mockResolvedValue(balances) });

    const finance = await getStuckStateDashboard({ deps, now: NOW, ...ROWS_VIEWER });
    const financeItem = item(finance, "payment-negative-credit-balances");
    expect(financeItem).toMatchObject({ domain: "payment", title: "Members with negative credit", severity: "critical", owner: "Finance", count: 2 });
    expect(financeItem?.details).toEqual([
      { id: "member-1", title: "Mere Parata", summary: "Credit balance $-25.00.", href: adminHref("member-detail", { id: "member-1" }), opens: "member" },
      { id: "member-2", title: "Mere Parata", summary: "Credit balance $-1.00.", href: adminHref("member-detail", { id: "member-2" }), opens: "member" },
    ]);
  });

  it("lists cancelled bookings still holding applied credit and names the command that returns it", async () => {
    const deps = moneyDeps({
      findOrphanedAppliedCredits: vi.fn().mockResolvedValue({
        findings: [{ bookingId: "booking-o", appliedCreditCents: 4_000 }],
      }),
    });
    const dashboard = await getStuckStateDashboard({ deps, now: NOW, viewerCanViewMembership: true, viewerCanViewFinance: true });

    const orphaned = item(dashboard, "payment-orphaned-applied-credit");
    expect(orphaned).toMatchObject({
      domain: "payment",
      title: "Cancelled bookings still holding credit",
      severity: "critical",
      owner: "Finance",
      count: 1,
    });
    expect(orphaned?.summary).toContain("pnpm run payments:backfill-orphaned-credits");
    expect(orphaned?.details).toEqual([
      { id: "booking-o", title: expect.stringMatching(/ - Aroha Ngata$/), summary: "$40.00 of applied credit not returned.", href: "/bookings/booking-o" },
    ]);
  });
});

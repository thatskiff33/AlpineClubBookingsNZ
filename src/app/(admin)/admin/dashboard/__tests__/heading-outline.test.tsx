// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The admin home's heading outline (#5216, `INV-PUB-006`): the "Admin
 * Dashboard" h1; "Handovers this week", "Recent Bookings" and "Quick Actions"
 * level 2 under it; and each quick action a level 3 under "Quick Actions". The
 * officer key cards are figures with a label, not sections, so their titles are
 * not headings. The real page renders; only its server reads are answered.
 */

vi.mock("@/lib/prisma", () => ({
  prisma: {
    manualRefundTask: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    memberCredit: { groupBy: vi.fn(async (): Promise<unknown[]> => []) },
    paymentRecoveryOperation: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    clubTimeSettings: { findUnique: vi.fn(async () => null) },
    member: { count: vi.fn(async () => 0), findUnique: vi.fn() },
    booking: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
    choreAssignment: { findMany: vi.fn(async () => []) },
    bedAllocation: { findMany: vi.fn(async () => []) },
    payment: { findMany: vi.fn(async () => []) },
    lodge: { count: vi.fn(async () => 1) },
  },
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "admin-1" } })) }));
vi.mock("@/lib/admin-pending-counts", () => ({ getAdminPendingCounts: vi.fn() }));
vi.mock("@/lib/hut-leader-coverage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/hut-leader-coverage")),
  getHutLeaderDashboardCoverage: vi.fn(),
}));
vi.mock("@/lib/module-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/module-settings")),
  loadEffectiveModuleFlags: vi.fn(async () => ({ bedAllocation: true })),
}));

import AdminDashboardPage from "../page";
import { getAdminPendingCounts } from "@/lib/admin-pending-counts";
import { ZERO_ADMIN_PENDING_COUNTS } from "@/lib/admin-work-queues";
import { getHutLeaderDashboardCoverage } from "@/lib/hut-leader-coverage";
import { prisma } from "@/lib/prisma";

const HANDOVER = {
  date: "2026-07-03",
  lodgeId: "lodge-a",
  lodgeName: "Alpine Lodge",
  lodgeActive: true,
  from: [{ memberId: "ann", name: "Ann Smith" }],
  to: [{ memberId: "ben", name: "Ben Jones" }],
};

const QUICK_ACTIONS = ["Members", "Seasons", "Bookings", "Promo Codes", "Chore Roster"];

function actor(accessRoles: unknown[]) {
  vi.mocked(prisma.member.findUnique).mockResolvedValue({
    id: "admin-1",
    canLogin: true,
    accessRoles,
  } as never);
}

beforeEach(() => {
  vi.mocked(getAdminPendingCounts).mockResolvedValue({
    ...ZERO_ADMIN_PENDING_COUNTS,
    unavailable: [],
  });
  vi.mocked(getHutLeaderDashboardCoverage).mockResolvedValue({
    unassignedDates: [],
    handovers: [],
  });
});

afterEach(() => {
  cleanup();
});

describe("/admin/dashboard heading outline (#5216)", () => {
  it("a Full Admin with a handover this week and work in a queue", async () => {
    actor([{ role: "ADMIN" }]);
    vi.mocked(getHutLeaderDashboardCoverage).mockResolvedValue({
      unassignedDates: [],
      handovers: [HANDOVER],
    });
    vi.mocked(getAdminPendingCounts).mockResolvedValue({
      ...ZERO_ADMIN_PENDING_COUNTS,
      unavailable: [],
      deletionRequests: 2,
    });
    render(await AdminDashboardPage());
    // The officer key cards and the secondary row are on screen, as figures.
    expect(screen.getByText("Roster Assignment")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual(["Handovers this week", "Recent Bookings", "Quick Actions"]);
    expect(headingNamesAt(3)).toEqual(QUICK_ACTIONS);
    expectSoundOutline("Admin Dashboard");
  });

  it("an officer with overview access only, on a quiet week", async () => {
    actor([{ role: null, roleDefinition: { overviewLevel: "VIEW" } }]);
    render(await AdminDashboardPage());
    expect(screen.queryByText("Roster Assignment")).not.toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual(["Recent Bookings", "Quick Actions"]);
    expect(headingNamesAt(3)).toEqual(QUICK_ACTIONS);
    expectSoundOutline("Admin Dashboard");
  });
});

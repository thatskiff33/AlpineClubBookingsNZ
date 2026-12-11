/**
 * The hub menu (C13 #4810): a hub root opens only when a page of that hub
 * would on its own area, a hub whose root would not open is left out of the
 * menu, and badges sum the queues.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { requireCalendarDate } from "@/lib/club-time";
import {
  hubMenuModel,
  pageQueueBadges,
  visibleDestinations,
  visibleLandings,
} from "@/lib/admin-hub-menu";
import {
  canOpenAdminPathWithMatrix,
  emptyAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  ZERO_ADMIN_PENDING_COUNTS,
  type AdminPendingCounts,
} from "@/lib/admin-work-queues";
import { adminHref } from "@/lib/admin-hubs";

// The switch is on since C18 (#4815); setting it off is the rollback, and the
// menu must then offer no hub landing. Read per call, so each test picks its state.
const hubs = vi.hoisted(() => ({ live: true }));

vi.mock("@/lib/admin-hubs/release", () => ({
  get ADMIN_HUBS_LIVE() {
    return hubs.live;
  },
}));

afterEach(() => {
  hubs.live = true;
});

const allOn: FeatureFlags = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, true]),
) as FeatureFlags;

const day = requireCalendarDate("2026-07-01");

function matrix(partial: Partial<AdminPermissionMatrix>): AdminPermissionMatrix {
  return { ...emptyAdminPermissionMatrix(), ...partial };
}

function counts(partial: Partial<AdminPendingCounts>): AdminPendingCounts {
  return { ...ZERO_ADMIN_PENDING_COUNTS, ...partial };
}

describe("a hub root's admission", () => {
  it("opens /admin/finance for a finance viewer, and not a path beneath it that is not a page", () => {
    const finance = matrix({ finance: "view" });
    expect(canOpenAdminPathWithMatrix(finance, "/admin/finance")).toBe(true);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/finance/")).toBe(true);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/finance?tab=payments")).toBe(true);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/finance/payments")).toBe(true);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/finance/x123")).toBe(false);
  });

  it("does not open another hub for a finance viewer", () => {
    const finance = matrix({ finance: "view" });
    expect(canOpenAdminPathWithMatrix(finance, "/admin/rules")).toBe(false);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/settings")).toBe(false);
    expect(canOpenAdminPathWithMatrix(finance, "/admin/system")).toBe(false);
    expect(canOpenAdminPathWithMatrix(finance, adminHref("fees"))).toBe(true);
    expect(canOpenAdminPathWithMatrix(finance, adminHref("payments"))).toBe(true);
  });

  it("opens neither /admin/finance nor /admin/finance/x123 for overview alone", () => {
    const overview = matrix({ overview: "edit" });
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance")).toBe(false);
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance/x123")).toBe(false);
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance/payments")).toBe(false);
  });
});

describe("which pages the hub lists", () => {
  it("hides a Full Admin page from anyone else, and a page whose module is off", () => {
    const support = matrix({ support: "edit" });
    expect(visibleDestinations(allOn, support, false).map((destination) => destination.page.id)).not.toContain(
      "access-roles",
    );
    expect(visibleDestinations(allOn, support, true).map((destination) => destination.page.id)).toContain(
      "access-roles",
    );
    const modulesOff = { ...allOn, xeroIntegration: false, internetBankingPayments: false };
    const finance = matrix({ finance: "view" });
    expect(
      visibleDestinations(modulesOff, finance, false).map((destination) => destination.page.id),
    ).not.toContain("internet-banking");
    expect(visibleDestinations(allOn, finance, false).map((destination) => destination.page.id)).toContain(
      "internet-banking",
    );
  });
});

describe("the hub menu", () => {
  it("offers the landing of each hub whose root opens, and none while the hubs switch is off", () => {
    const officer = matrix({ finance: "edit", overview: "edit" });
    expect(visibleLandings(allOn, officer, true).map((page) => page.id)).toEqual(["finance-landing"]);
    // The rollback: `hub-landing.tsx` answers Not Found, so no landing is offered.
    hubs.live = false;
    expect(visibleLandings(allOn, officer, true)).toEqual([]);
    expect(visibleLandings(allOn, matrix({ finance: "edit", bookings: "edit", content: "edit" }), true)).toEqual([]);
  });

  it("does not link a hub whose root this officer cannot open", () => {
    const finance = matrix({ finance: "view" });
    const model = hubMenuModel(
      ["dashboard", "bookings", "rules", "finance", "settings", "system", "lodge-ops"],
      allOn,
      finance,
      false,
      day,
      ZERO_ADMIN_PENDING_COUNTS,
      "ok",
    );
    expect(model.rows.map((row) => row.key)).toEqual(["finance"]);
    expect(canOpenAdminPathWithMatrix(finance, adminHref("fees"))).toBe(true);
  });

  it("keeps Fees & booking rules for a bookings officer, and leaves Lodge out when only Rooms & Beds would open", () => {
    const bookings = matrix({ bookings: "view" });
    const model = hubMenuModel(
      ["bookings", "rules", "lodge-ops"],
      allOn,
      bookings,
      false,
      day,
      ZERO_ADMIN_PENDING_COUNTS,
      "ok",
    );
    expect(model.rows.map((row) => row.key)).toEqual(["bookings", "rules"]);
    expect(canOpenAdminPathWithMatrix(bookings, adminHref("rooms-beds"))).toBe(true);
    expect(canOpenAdminPathWithMatrix(bookings, "/admin/lodge-ops")).toBe(false);
  });

  it("drops a hub whose pages this officer cannot open", () => {
    const model = hubMenuModel(
      ["dashboard", "finance", "website"],
      allOn,
      matrix({ overview: "edit" }),
      false,
      day,
      ZERO_ADMIN_PENDING_COUNTS,
      "ok",
    );
    expect(model.rows.map((row) => row.key)).toEqual(["dashboard"]);
  });

  it("puts booking-request and unpaid-stay counts on Bookings, and every visible queue on Home", () => {
    const model = hubMenuModel(
      ["dashboard", "bookings", "system"],
      allOn,
      matrix({ overview: "edit", bookings: "edit", support: "edit" }),
      true,
      day,
      counts({
        bookingReviews: 3,
        unpaidFinishedStays: 2,
        stuckStatesAffected: 1,
      }),
      "ok",
    );
    expect(model.rows.find((row) => row.key === "bookings")?.badge).toEqual({
      count: 5,
      danger: false,
    });
    expect(model.rows.find((row) => row.key === "dashboard")?.badge).toEqual({
      count: 6,
      danger: true,
    });
    const byPage = pageQueueBadges(
      day,
      counts({ bookingReviews: 3, unpaidFinishedStays: 2 }),
      allOn,
      matrix({ bookings: "edit" }),
    );
    expect(byPage.get("booking-requests")).toEqual({ count: 3, danger: false });
    expect(byPage.get("bookings")).toEqual({ count: 2, danger: false });
  });

  it("shows the counts error when Home is not in the menu", () => {
    const model = hubMenuModel(
      ["bookings"],
      allOn,
      matrix({ bookings: "edit" }),
      false,
      day,
      counts({ bookingReviews: 3 }),
      "error",
    );
    expect(model.rows.map((row) => row.key)).toEqual(["bookings"]);
    expect(model.homeCountsFailed).toBe(true);
    expect(model.rows[0]?.badge).toBeNull();
  });

  it("tells Home when the counts failed and shows no number on another hub", () => {
    const model = hubMenuModel(
      ["dashboard", "bookings"],
      allOn,
      matrix({ overview: "edit", bookings: "edit" }),
      false,
      day,
      counts({ bookingReviews: 3 }),
      "error",
    );
    expect(model.homeCountsFailed).toBe(true);
    expect(model.homeCountsPartial).toBe(false);
    expect(model.rows.every((row) => row.badge === null)).toBe(true);
  });

  it("withholds a hub's number when one of its queues failed to count", () => {
    const model = hubMenuModel(
      ["dashboard", "bookings"],
      allOn,
      matrix({ overview: "edit", bookings: "edit" }),
      false,
      day,
      counts({ bookingReviews: 3, unavailable: ["unpaidFinishedStays"] }),
      "ok",
    );
    expect(model.homeCountsFailed).toBe(true);
    expect(model.homeCountsPartial).toBe(true);
    expect(model.rows.find((row) => row.key === "bookings")?.badge).toBeNull();
  });
});

/**
 * The hub menu (C13 #4810): a hub root opens only when a page of that hub
 * would, an empty hub is left out of the menu, and badges sum the queues.
 */
import { describe, expect, it } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { requireCalendarDate } from "@/lib/club-time";
import {
  hubMenuModel,
  pageQueueBadges,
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

  it("opens neither /admin/finance nor /admin/finance/x123 for overview alone", () => {
    const overview = matrix({ overview: "edit" });
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance")).toBe(false);
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance/x123")).toBe(false);
    expect(canOpenAdminPathWithMatrix(overview, "/admin/finance/payments")).toBe(false);
  });
});

describe("the hub menu", () => {
  it("offers no landing while the hubs switch is off", () => {
    expect(visibleLandings(allOn, matrix({ finance: "edit", overview: "edit" }), true)).toEqual(
      [],
    );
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

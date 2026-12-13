/**
 * While the hubs switch is on, the command palette also offers each landing
 * whose root would open (C13 #4810). Page entries stay.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import { requireCalendarDate } from "@/lib/club-time";

const hubs = vi.hoisted(() => ({ live: true }));

vi.mock("@/lib/admin-hubs/release", () => ({
  get ADMIN_HUBS_LIVE() {
    return hubs.live;
  },
}));

import { getAdminFeatureSearchIndex } from "@/components/admin-sidebar";
import { isFullAdmin } from "@/lib/access-roles";
import { SWEEP_GRIDS } from "@/lib/__tests__/helpers/admin-sweep-grids";
import { hubMenuModel } from "@/lib/admin-hub-menu";
import { ADMIN_HUBS, ADMIN_PAGES } from "@/lib/admin-hubs";
import { isHubRootLanding } from "@/lib/admin-hubs/define";
import { canOpenAdminPath, emptyAdminPermissionMatrix, getAdminPermissionMatrix } from "@/lib/admin-permissions";
import { ZERO_ADMIN_PENDING_COUNTS } from "@/lib/admin-work-queues";

const allOn: FeatureFlags = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, true]),
) as FeatureFlags;

const day = requireCalendarDate("2026-07-01");

function matrix(partial: Partial<AdminPermissionMatrix>): AdminPermissionMatrix {
  return { ...emptyAdminPermissionMatrix(), ...partial };
}

afterEach(() => {
  hubs.live = true;
});

describe("palette landings while the hubs switch is off (the rollback)", () => {
  it("offers no hub landing, which `hub-landing.tsx` would answer Not Found, and keeps the pages", () => {
    hubs.live = false;
    const landings = new Set(ADMIN_PAGES.filter(isHubRootLanding).map((page) => page.hubPath));
    expect(landings.size).toBeGreaterThan(3);
    const index = getAdminFeatureSearchIndex(
      day,
      allOn,
      matrix({ finance: "edit", bookings: "edit", content: "edit", overview: "edit" }),
      true,
    );
    expect(index.length).toBeGreaterThan(10);
    expect(index.filter((entry) => landings.has(entry.href)).map((entry) => entry.href)).toEqual([]);
  });
});

describe("palette landings while the hubs switch is on", () => {
  it("offers the Finance landing to a finance viewer, and keeps the Payments page", () => {
    const index = getAdminFeatureSearchIndex(day, allOn, matrix({ finance: "view" }), false);
    const hrefs = index.map((entry) => entry.href);
    expect(hrefs).toContain("/admin/finance");
    expect(hrefs).toContain("/admin/finance/payments");
    expect(hrefs).toContain("/admin/rules/fees");
    expect(index.find((entry) => entry.href === "/admin/finance")?.label).toBe("Finance");
    expect(hrefs).not.toContain("/admin/website");
    expect(hrefs).not.toContain("/admin/rules");
    expect(hrefs).not.toContain("/admin/settings");
    expect(hrefs).not.toContain("/admin/system");
  });

  it("names the Bookings landing so the palette does not show two Bookings entries", () => {
    const index = getAdminFeatureSearchIndex(day, allOn, matrix({ bookings: "view" }), false);
    expect(index.find((entry) => entry.href === "/admin/booking-desk")?.label).toBe(
      "Bookings home",
    );
    expect(index.some((entry) => entry.label === "Bookings" && entry.href !== "/admin/booking-desk")).toBe(
      true,
    );
  });

  it("does not offer the Finance landing to overview alone", () => {
    const index = getAdminFeatureSearchIndex(day, allOn, matrix({ overview: "edit" }), false);
    expect(index.map((entry) => entry.href)).not.toContain("/admin/finance");
  });

  it("shows a sidebar row and a palette landing exactly when that root admits the sweep grid", () => {
    const landings = ADMIN_PAGES.filter(isHubRootLanding);
    expect(landings).toHaveLength(9);
    const keys = ADMIN_HUBS.map((hub) => hub.key);
    const mismatches: string[] = [];
    for (const grid of SWEEP_GRIDS) {
      const permissionMatrix = getAdminPermissionMatrix(grid.member);
      const fullAdmin = isFullAdmin(grid.member);
      const rows = hubMenuModel(
        keys,
        allOn,
        permissionMatrix,
        fullAdmin,
        day,
        ZERO_ADMIN_PENDING_COUNTS,
        "ok",
      ).rows;
      const palette = getAdminFeatureSearchIndex(day, allOn, permissionMatrix, fullAdmin);
      for (const landing of landings) {
        const admitted = canOpenAdminPath(grid.member, landing.hubPath);
        const inMenu = rows.some((row) => row.href === landing.hubPath);
        const inPalette = palette.some((entry) => entry.href === landing.hubPath);
        if (inMenu !== admitted || inPalette !== admitted) {
          mismatches.push(
            `${grid.label} ${landing.hubPath}: admitted ${admitted}, menu ${inMenu}, palette ${inPalette}`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});

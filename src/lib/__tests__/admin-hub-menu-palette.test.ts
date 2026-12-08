/**
 * While the hubs switch is on, the command palette also offers each landing
 * whose root would open (C13 #4810). Page entries stay.
 */
import { describe, expect, it, vi } from "vitest";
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
import { emptyAdminPermissionMatrix } from "@/lib/admin-permissions";

const allOn: FeatureFlags = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, true]),
) as FeatureFlags;

const day = requireCalendarDate("2026-07-01");

function matrix(partial: Partial<AdminPermissionMatrix>): AdminPermissionMatrix {
  return { ...emptyAdminPermissionMatrix(), ...partial };
}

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
});

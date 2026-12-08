/**
 * Hub landing routes (C13 #4810). While the hubs switch is off, or the hub
 * is unknown, the route is not found. An officer who can open nothing in the
 * hub is sent to a page they can open, and the pending counts are not fetched.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hubs = vi.hoisted(() => ({ live: false }));
const nav = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("not-found");
  }),
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));
const counts = vi.hoisted(() => ({
  fetched: vi.fn(async () => ({})),
}));
const menu = vi.hoisted(() => ({
  links: [] as { page: { id: string; hub: string; label: string }; href: string }[],
}));

vi.mock("@/lib/admin-hubs/release", () => ({
  get ADMIN_HUBS_LIVE() {
    return hubs.live;
  },
}));
vi.mock("next/navigation", () => ({
  notFound: nav.notFound,
  redirect: nav.redirect,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { member: { findUnique: async () => null } },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () => ({}),
}));
vi.mock("@/lib/admin-hub-menu", () => ({
  visibleDestinations: () => menu.links,
  pageQueueBadges: () => new Map(),
}));
vi.mock("@/lib/admin-pending-counts", () => ({
  getAdminPendingCounts: counts.fetched,
}));
vi.mock("@/lib/club-time/server", () => ({
  clubTime: async () => ({ today: () => "2026-07-01" }),
}));

import { HubLandingPage } from "@/components/admin/hub-landing";

describe("HubLandingPage", () => {
  beforeEach(() => {
    hubs.live = false;
    menu.links = [];
    nav.notFound.mockClear();
    nav.redirect.mockClear();
    counts.fetched.mockClear();
  });

  it("is not found while the hubs switch is off", async () => {
    await expect(HubLandingPage({ hubKey: "finance" })).rejects.toThrow("not-found");
    expect(counts.fetched).not.toHaveBeenCalled();
  });

  it("is not found for an unknown hub", async () => {
    hubs.live = true;
    await expect(
      HubLandingPage({ hubKey: "nope" as "finance" }),
    ).rejects.toThrow("not-found");
    expect(counts.fetched).not.toHaveBeenCalled();
  });

  it("redirects when the officer can open no page of the hub, without fetching counts", async () => {
    hubs.live = true;
    await expect(HubLandingPage({ hubKey: "finance" })).rejects.toThrow("redirect:/dashboard");
    expect(counts.fetched).not.toHaveBeenCalled();
  });

  it("redirects when the open pages belong to another hub", async () => {
    hubs.live = true;
    menu.links = [
      { page: { id: "payments", hub: "website", label: "Payments" }, href: "/admin/payments" },
    ];
    await expect(HubLandingPage({ hubKey: "finance" })).rejects.toThrow("redirect:/dashboard");
    expect(counts.fetched).not.toHaveBeenCalled();
  });
});

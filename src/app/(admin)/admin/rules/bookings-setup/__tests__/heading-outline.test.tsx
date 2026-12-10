// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyAdminPermissionMatrix } from "@/lib/admin-permissions";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Bookings Setup's heading outline (#5216, `INV-PUB-006`): the "Bookings
 * Setup" h1, and the Member guests policy card a level 2 under it, in each
 * state the card renders. The page and the card render for real; only the two
 * server reads behind the page are answered here.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));

vi.mock("@/lib/module-settings", () => ({ loadEffectiveModuleFlags: vi.fn() }));
vi.mock("@/app/(admin)/admin/settings/setup/permission-matrix", () => ({
  loadAdminSetupPermissionMatrix: vi.fn(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));

import BookingsSetupHubPage from "@/app/(admin)/admin/rules/bookings-setup/page";
import { loadAdminSetupPermissionMatrix } from "@/app/(admin)/admin/settings/setup/permission-matrix";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";

const ALL_ON = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;

const SETTINGS = {
  settings: {
    approvalRequired: true,
    pendingHoldExpiryDays: 7,
    openMemberSearchEnabled: false,
    openMemberSearchIncludesMinors: false,
  },
  updatedAt: "2026-06-01T00:00:00.000Z",
  configured: true,
  bounds: { pendingHoldExpiryDaysMin: 1, pendingHoldExpiryDaysMax: 60 },
};

async function renderPage(answer: () => Response | Promise<Response>, memberGuests = true) {
  vi.mocked(loadEffectiveModuleFlags).mockResolvedValue({ ...ALL_ON, memberGuests });
  vi.mocked(loadAdminSetupPermissionMatrix).mockResolvedValue({
    ...emptyAdminPermissionMatrix(),
    overview: "view",
    bookings: "edit",
    lodge: "view",
    support: "view",
  });
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(await BookingsSetupHubPage());
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

const H1 = "Bookings Setup";

describe("/admin/rules/bookings-setup heading outline (#5216)", () => {
  it("while the member-guest policy loads", async () => {
    await renderPage(() => new Promise<Response>(() => {}));
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit, module on", true, true],
    ["a view-only officer, module on", false, true],
    ["an officer who can edit, module off", true, false],
  ])("loaded, for %s", async (_who, canEdit, memberGuests) => {
    access.canEdit = canEdit;
    await renderPage(() => Response.json(SETTINGS), memberGuests);
    expect(await screen.findByRole("heading", { level: 2, name: "Member guests" })).toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it("the member-guest policy failed to load", async () => {
    await renderPage(() => Response.json({ error: "down" }, { status: 500 }));
    await screen.findByText(/down|Failed/);
    expectSoundOutline(H1);
  });
});

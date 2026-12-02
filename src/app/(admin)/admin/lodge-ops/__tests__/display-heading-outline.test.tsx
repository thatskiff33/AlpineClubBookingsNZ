// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listDisplayConditions } from "@/lib/lodge-display/conditions";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Lobby Display pages' heading outlines in every state each renders
 * (#5216, `INV-PUB-006`): the hub with and without its guided-setup lead card,
 * Devices, Layouts, Templates, Reference and the visual builder. One h1 per
 * page and its cards level 2 under it. Real pages and cards; only `fetch`, the
 * session, the router and the hub's two counts are faked.
 */

const mocks = vi.hoisted(() => ({ templateCount: 7, pairedDeviceCount: 1 }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "officer-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/lodge-ops/display",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
// The hub's server reads: its module flags, and the two counts that decide
// whether it leads with the guided-setup card.
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () => ({ lobbyDisplay: true }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    displayTemplate: { count: async () => mocks.templateCount },
    lodgeDisplayDevice: { count: async () => mocks.pairedDeviceCount },
  },
}));

import DisplayHubPage from "../display/page";
import DisplayBuilderPage from "../display/builder/page";
import DisplayDevicesPage from "../display/devices/page";
import DisplayLayoutsPage from "../display/layouts/page";
import DisplayReferencePage from "../display/reference/page";
import DisplayTemplatesPage from "../display/templates/page";

type State = "loading" | "loaded" | "failed";

const LODGE = { id: "lodge-1", name: "Ruapehu Lodge", slug: "ruapehu", active: true };

/** Each read by path prefix; the longest matching prefix wins. */
const READS: Record<string, unknown> = {
  "/api/admin/lodges": { lodges: [LODGE] },
  "/api/admin/display/devices": { devices: [] },
  "/api/admin/display/layouts": { layouts: [] },
  "/api/admin/display/templates": { templates: [] },
  "/api/admin/display/lodge-config": {
    lodgeId: "lodge-1",
    lodgeName: "Ruapehu Lodge",
    displayConfig: {},
    displayNameGranularity: null,
    displayNotice: null,
    showGuestPhonesOnScreens: false,
  },
  "/api/admin/display/reference/conditions": {
    lodgeId: "lodge-1",
    lodgeName: "Ruapehu Lodge",
    conditions: listDisplayConditions().map((condition) => ({
      name: condition.name,
      value: false,
    })),
  },
};

/** Every read answers from `READS`, hangs, or fails, by state. */
function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") {
        return Response.json({ error: "The service is unavailable" }, { status: 500 });
      }
      const url = String(input);
      const key = Object.keys(READS)
        .filter((prefix) => url.startsWith(prefix))
        .sort((a, b) => b.length - a.length)[0];
      if (!key) throw new Error(`Unstubbed fetch in test: ${url}`);
      return Response.json(READS[key]);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.templateCount = 7;
  mocks.pairedDeviceCount = 1;
});

const STATES: State[] = ["loading", "loaded", "failed"];

describe("/admin/lodge-ops/display heading outline (#5216)", () => {
  it("leading with the guided-setup card, before any screen works", async () => {
    mocks.pairedDeviceCount = 0;
    render(await DisplayHubPage());
    expect(headingNamesAt(2)[0]).toBe("Guided setup — nothing on your screens yet");
    expectSoundOutline("Lobby Display");
  });

  it("once a screen works, the setup card is one card of the grid", async () => {
    render(await DisplayHubPage());
    expect(headingNamesAt(2)).toContain("Guided setup");
    expect(headingNamesAt(2)).not.toContain("Guided setup — nothing on your screens yet");
    expectSoundOutline("Lobby Display");
  });
});

describe("/admin/lodge-ops/display/devices heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<DisplayDevicesPage />);
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(["Setting up a screen", "Add a display device", "Devices"]);
    expectSoundOutline("Display Devices");
  });
});

describe("/admin/lodge-ops/display/layouts heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<DisplayLayoutsPage />);
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(["Layouts", "New layout"]);
    expectSoundOutline("Display Layouts");
  });
});

describe("/admin/lodge-ops/display/templates heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<DisplayTemplatesPage />);
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(["Templates", "New template"]);
    expectSoundOutline("Display Templates");
  });
});

describe("/admin/lodge-ops/display/reference heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<DisplayReferencePage />);
    if (state === "loaded") await screen.findByText("Ruapehu Lodge", { exact: false });
    expect(headingNamesAt(2)).toEqual([
      "Layout vs Template",
      "Template gallery",
      "Modules",
      "Conditions",
      "CSS tokens",
    ]);
    expectSoundOutline("Display Reference");
  });
});

describe("/admin/lodge-ops/display/builder heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<DisplayBuilderPage />);
    if (state === "loaded") await screen.findByText("Modules");
    if (state === "failed") await screen.findByRole("button", { name: "Try again" });
    expect(headingNamesAt(2)).toEqual(
      state === "loaded" ? [expect.stringMatching(/^Canvas/), "Modules"] : [],
    );
    expectSoundOutline("Display Builder");
  });
});

// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Lodges pages' heading outlines in every state each renders (#5216,
 * `INV-PUB-006`): the Lodges list, a lodge's configuration page, its setup
 * wizard step by step, and its three settings sub-pages, where the one card is
 * the page and so its title is the h1. Real pages and cards; only `fetch`, the
 * session and the router are faked.
 */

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
  usePathname: () => "/admin/lodge-ops/lodges/lodge-1",
  useParams: () => ({ id: "lodge-1" }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import AdminLodgesPage from "../lodges/page";
import LodgeConfigurationHubPage from "../lodges/[id]/page";
import LodgeSetupPage from "../lodges/[id]/setup/page";
import LodgeCentralLodgePage from "../lodges/[id]/central-lodge/page";
import LodgeDisplaySettingsPage from "../lodges/[id]/display/page";
import LodgeRosterSettingsPage from "../lodges/[id]/roster/page";

type State = "loading" | "loaded" | "failed";

const LODGE = {
  id: "lodge-1",
  name: "Ruapehu Lodge",
  slug: "ruapehu",
  active: true,
  address: null,
  doorCode: null,
  travelNote: null,
};

// Every module on, so the lodge page draws each optional card.
const MODULES = {
  settings: { bedAllocation: true, hutLeaders: true, lobbyDisplay: true, lockers: true, chores: true },
};

/** Each read by path prefix; the longest matching prefix wins. */
const READS: Record<string, unknown> = {
  "/api/admin/lodges/lodge-1/central-lodge": {
    lodgeId: "lodge-1",
    lodgeName: "Ruapehu Lodge",
    lodgeActive: true,
    centralLodgeId: null,
    ownedLodges: [],
    answersForCentralLodgeId: null,
    linkHeldBy: null,
    suggestedCentralLodgeId: null,
    otherLodgesEnabled: true,
    registeredWithCentralServer: true,
  },
  "/api/admin/lodges/lodge-1/roster-settings": {
    lodgeId: "lodge-1",
    lodgeName: "Ruapehu Lodge",
    rosterNameGranularity: null,
    defaultRosterNameGranularity: "FULL_NAME",
    memberLodgeRosterEnabled: true,
  },
  "/api/admin/lodges": { lodges: [LODGE] },
  "/api/admin/modules": MODULES,
  "/api/admin/other-lodges": { lodges: [] },
  "/api/admin/bed-allocation/rooms": { rooms: [] },
  "/api/admin/lodge-settings": { capacity: 12 },
  "/api/admin/lockers": { lockers: [] },
  "/api/admin/seasons": [],
  "/api/admin/chores": [],
  "/api/admin/lodge-settings/school-hut-leaders": {
    kinds: {
      teacherOnBooking: true,
      custodian: true,
      memberOnBooking: true,
      memberStayingSeparately: true,
    },
  },
  "/api/admin/display/lodge-config": {
    lodgeId: "lodge-1",
    lodgeName: "Ruapehu Lodge",
    displayConfig: {},
    displayNameGranularity: null,
    displayNotice: null,
    showGuestPhonesOnScreens: false,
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
  MODULES.settings.bedAllocation = true;
});

const STATES: State[] = ["loading", "loaded", "failed"];
const params = Promise.resolve({ id: "lodge-1" });

describe("/admin/lodge-ops/lodges heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<AdminLodgesPage />);
    if (state === "loaded") await screen.findByText("Ruapehu Lodge");
    if (state === "failed") await screen.findAllByRole("alert");
    // The Other lodges list's card repeats its section's h2, so it is no
    // heading of its own.
    expect(headingNamesAt(2)).toEqual(["Lodge properties", "Other lodges"]);
    expectSoundOutline("Lodges");
  });

  it("with the add-lodge form open", async () => {
    serve("loaded");
    render(<AdminLodgesPage />);
    await screen.findByText("Ruapehu Lodge");
    fireEvent.click(screen.getByRole("button", { name: "Add lodge" }));
    expect(headingNamesAt(2)).toEqual(["Add lodge", "Lodge properties", "Other lodges"]);
    expectSoundOutline("Lodges");
  });
});

describe("/admin/lodge-ops/lodges/[id] heading outline (#5216)", () => {
  it("loaded, with every module on", async () => {
    serve("loaded");
    render(<LodgeConfigurationHubPage />);
    await screen.findByRole("heading", { level: 1, name: "Ruapehu Lodge" });
    expect(headingNamesAt(2)).toEqual(
      expect.arrayContaining(["Identity", "Lobby display", "Member roster", "Central lodge"]),
    );
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline("Ruapehu Lodge");
  });

  it.each(["loading", "failed"] as const)("%s keeps a hidden h1", async (state) => {
    serve(state);
    render(<LodgeConfigurationHubPage />);
    if (state === "failed") await screen.findByRole("alert");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline("Lodge");
  });
});

describe("/admin/lodge-ops/lodges/[id]/setup heading outline (#5216)", () => {
  // With beds the wizard seeds rooms; without, it asks for a typed capacity.
  it.each([
    [true, "Rooms & beds"],
    [false, "Capacity"],
  ] as const)("each step, from identity to finish (bed allocation %s)", async (beds, sizing) => {
    MODULES.settings.bedAllocation = beds;
    serve("loaded");
    render(<LodgeSetupPage />);
    await screen.findByRole("heading", { level: 1, name: "Set up Ruapehu Lodge" });
    const seen: string[] = [];
    for (;;) {
      const [step] = headingNamesAt(2);
      seen.push(step);
      expect(headingNamesAt(2)).toHaveLength(1);
      expectSoundOutline("Set up Ruapehu Lodge");
      const skip = screen.queryByRole("button", { name: /^(Skip for now|Continue)$/ });
      if (!skip) break;
      fireEvent.click(skip);
    }
    expect(seen).toEqual([
      "Lodge identity",
      sizing,
      "Lockers",
      "Seasons & rates",
      "Chores",
      expect.stringMatching(/^(All set|Not ready for bookings yet|Setup steps finished)$/),
    ]);
  });

  it.each(["loading", "failed"] as const)("%s keeps a hidden h1", async (state) => {
    serve(state);
    render(<LodgeSetupPage />);
    if (state === "failed") await screen.findByText("Failed to load lodge", { exact: false });
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline("Lodge Setup");
  });
});

describe("a lodge's settings sub-pages: the card is the page (#5216)", () => {
  it.each([
    ["central-lodge", LodgeCentralLodgePage, "Central lodge"],
    ["roster", LodgeRosterSettingsPage, "Member roster"],
  ] as const)("%s, in every state", async (_page, Page, title) => {
    for (const state of STATES) {
      serve(state);
      render(await Page({ params }));
      if (state === "loaded") await screen.findByRole("button", { name: "Edit" });
      if (state === "failed") await screen.findByRole("alert");
      expectSoundOutline(title);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each(STATES)("display, %s", async (state) => {
    serve(state);
    render(await LodgeDisplaySettingsPage({ params }));
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expectSoundOutline("Lobby display");
  });
});

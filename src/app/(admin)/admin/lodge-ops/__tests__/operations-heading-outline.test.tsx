// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Lodge hub's day-to-day screens' heading outlines in every state each
 * renders (#5216, `INV-PUB-006`): Rooms & Beds, Chores, the Chore Roster, Hut
 * Leaders, Work Parties, Lockers, the Lodge Kiosk, Lodge Instructions and
 * Lodge Maintenance's four tabs. One h1 per screen and its cards level 2 under
 * it. Real pages and cards; only `fetch`, the session, the router, the club's
 * identity and the server reads are faked.
 */

const FULL_EDIT = {
  overview: "edit",
  bookings: "edit",
  membership: "edit",
  finance: "edit",
  lodge: "edit",
  content: "edit",
  support: "edit",
} as const;

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "officer-1", adminPermissionMatrix: FULL_EDIT } },
  }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/lodge-ops",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  redirect: vi.fn(),
}));
// The club's identity comes from the root layout's provider; its default here.
vi.mock("@/components/club-identity-provider", async () => {
  const { clubIdentity } = await import("@/config/club-identity");
  return { useClubIdentity: () => clubIdentity };
});
// Lodge Maintenance's server reads.
vi.mock("@/lib/admin-layout-guard", () => ({
  guardAdminLayout: async () => ({ outcome: "allow" }),
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: async () => ({ maintenanceReports: true }),
}));

import { RoomsBedsManager } from "@/components/admin/rooms-beds-manager";
import ChoresPage from "../chores/page";
import HutLeadersPage from "../hut-leaders/page";
import LockersPage from "../lockers/page";
import LodgeKioskPage from "../lodge/page";
import LodgeInstructionsPage from "../lodge-instructions/page";
import MaintenanceReportsPage from "../maintenance-reports/page";
import RosterPage from "../roster/page";
import WorkPartiesPage from "../work-parties/page";

type State = "loading" | "loaded" | "failed";

const LODGE = { id: "lodge-1", name: "Ruapehu Lodge", slug: "ruapehu", active: true };

const CHORE = {
  id: "chore-1",
  name: "Breakfast dishes",
  description: null,
  recommendedPeopleMin: 1,
  recommendedPeopleMax: 2,
  isEssential: false,
  ageRestriction: "ANY",
  conditionalNote: null,
  minAge: 0,
  sortOrder: 1,
  timeOfDay: "MORNING",
  frequencyMode: "DAILY",
  frequencyDays: null,
  frequencyDaysOfWeek: [],
  active: true,
  lodgeId: "lodge-1",
};

const ROSTER = {
  date: "2026-07-01",
  lodgeId: "lodge-1",
  revision: "revision-1",
  guestCount: 1,
  guests: [
    {
      id: "guest-1",
      bookingId: "booking-1",
      bookingGroupLabel: "Booking for Aroha Booker",
      firstName: "Aroha",
      lastName: "Guest",
      ageTier: "ADULT",
    },
  ],
  assignments: [],
  templates: [],
  guestHistory: {},
};

const WORK_PARTY = {
  id: "event-1",
  name: "Spring working bee",
  description: null,
  startDate: "2026-10-01",
  endDate: "2026-10-03",
  discountPercent: 50,
  active: true,
  onCalendar: false,
  lodgeId: "lodge-1",
  lodge: { id: "lodge-1", name: "Ruapehu Lodge" },
  _count: { bookings: 0 },
};

const KIOSK_ACCOUNT = {
  id: "kiosk-1",
  email: "kiosk@example.test",
  firstName: "Lodge",
  lastName: "Kiosk",
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
  boundLodgeId: "lodge-1",
  boundLodgeName: "Ruapehu Lodge",
  binding: "bound",
};

/** Each read by path prefix; the longest matching prefix wins. */
const READS: Record<string, unknown> = {
  "/api/admin/lodges": { lodges: [LODGE] },
  "/api/admin/modules": { settings: { bedAllocation: true } },
  "/api/admin/bed-allocation/rooms": {
    rooms: [],
    capacity: {
      capacity: 0,
      source: "unconfigured_lodge",
      bedAllocationEnabled: true,
      activeBedCount: 0,
      fallbackCapacity: 0,
    },
    canImportFromConfig: false,
    configBeds: [],
  },
  "/api/admin/bed-allocation/settings": {
    settings: {
      autoAllocationEnabled: true,
      allocationPriorityOrder: ["BOOKING_COHESION", "STAY_CONTINUITY"],
      authoritativeLodgeId: "lodge-1",
      settingsId: "lodge-1",
      source: "LODGE",
      fallback: "NONE",
      updatedByMemberId: "officer-1",
      updatedAt: "2026-07-01T00:00:00.000Z",
    },
  },
  "/api/admin/chores": [CHORE],
  "/api/admin/roster/status": { statuses: [] },
  "/api/admin/roster": ROSTER,
  "/api/admin/occupancy": { nights: [] },
  "/api/admin/hut-leaders/unassigned-dates": {
    unassignedDates: [{ date: "2026-07-04", lodgeId: "lodge-1", bookingCount: 1, guestCount: 2 }],
  },
  "/api/admin/hut-leaders/eligible-members": { members: [] },
  "/api/admin/hut-leaders": { assignments: [] },
  "/api/admin/work-parties": { events: [WORK_PARTY] },
  "/api/admin/lockers": { lockers: [], members: [] },
  "/api/admin/lodge-instructions": { documents: [] },
  "/api/admin/lodge": { accounts: [KIOSK_ACCOUNT], defaultLodgeName: "Ruapehu Lodge" },
  "/api/admin/maintenance-reports/questions": { questions: [] },
  "/api/admin/maintenance-reports/tokens": { signs: [] },
  "/api/admin/maintenance-reports/settings": {
    settings: {
      anonymousReportsEnabled: false,
      photosEnabled: true,
      anonymousPhotosEnabled: false,
      photoRetentionDays: 90,
      anonymousContactPrompt: false,
    },
    limits: { photoRetentionDaysMin: 7, photoRetentionDaysMax: 365 },
  },
  "/api/admin/maintenance-reports": {
    reports: [],
    lodges: [LODGE],
    total: 0,
    page: 1,
    pageSize: 25,
    totalPages: 1,
    outstandingCount: 0,
  },
};

/**
 * Every read answers from `READS`, hangs, or fails, by state. The lodge list
 * always answers: a screen whose lodge never resolves draws none of its cards.
 */
function serve(state: State) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const key = Object.keys(READS)
        .filter((prefix) => url.startsWith(prefix))
        .sort((a, b) => b.length - a.length)[0];
      if (!key) throw new Error(`Unstubbed fetch in test: ${url}`);
      if (key !== "/api/admin/lodges") {
        if (state === "loading") return new Promise<Response>(() => {});
        if (state === "failed") {
          // A refused read (4xx) carries the server's sentence on screen; a 5xx
          // on a screen moved onto the shared refusal readers (#5347) shows
          // the screen's own message, which these probes do not wait for.
          return Response.json({ error: "The service is unavailable" }, { status: 409 });
        }
      }
      return Response.json(READS[key]);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const STATES: State[] = ["loading", "loaded", "failed"];

describe("/admin/lodge-ops/rooms-beds heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<RoomsBedsManager permissionMatrix={FULL_EDIT} />);
    if (state === "loaded") await screen.findByText("Room Inventory");
    if (state === "failed") await screen.findAllByRole("alert");
    expect(headingNamesAt(2)).toEqual(
      state === "loaded"
        ? expect.arrayContaining(["Room Inventory", "Allocation preferences"])
        : expect.arrayContaining(["Allocation preferences"]),
    );
    expectSoundOutline("Rooms & Beds");
  });
});

describe("/admin/lodge-ops/chores heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<ChoresPage />);
    if (state === "loaded") await screen.findByText("Breakfast dishes");
    if (state === "failed") await screen.findAllByText(/The service is unavailable/);
    expect(headingNamesAt(2)).toEqual(state === "loaded" ? ["Morning Chores"] : []);
    expectSoundOutline("Chores");
  });

  it("with the new-chore form open", async () => {
    serve("loaded");
    render(<ChoresPage />);
    await screen.findByText("Breakfast dishes");
    fireEvent.click(screen.getByRole("button", { name: /Add Chore/ }));
    expect(headingNamesAt(2)).toEqual(["New Chore", "Morning Chores"]);
    expectSoundOutline("Chores");
  });
});

describe("/admin/lodge-ops/roster heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<RosterPage />);
    await screen.findByText("Select Date");
    if (state === "loaded") await screen.findByText(/^Roster for /);
    if (state === "failed") await screen.findByText(/roster for this lodge night is unavailable/);
    expect(headingNamesAt(2)[0]).toBe("Select Date");
    if (state === "loaded") expect(headingNamesAt(2)[1]).toMatch(/^Roster for /);
    expectSoundOutline("Chore Roster");
  });
});

describe("/admin/lodge-ops/hut-leaders heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<HutLeadersPage />);
    await screen.findByText(/^New .* Assignment$/);
    if (state === "loaded") await screen.findByText(/^Upcoming nights with no/);
    expect(headingNamesAt(2)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^New .* Assignment$/)]),
    );
    expectSoundOutline(/Assignments$/);
  });
});

describe("/admin/lodge-ops/work-parties heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<WorkPartiesPage />);
    if (state === "loaded") await screen.findByText("Spring working bee");
    if (state === "failed") await screen.findByText("The service is unavailable");
    if (state === "loaded") {
      expect(headingNamesAt(2)).toEqual([expect.stringMatching(/^Spring working bee/)]);
    }
    expectSoundOutline("Work Parties");
  });

  it("with the new-event form open", async () => {
    serve("loaded");
    render(<WorkPartiesPage />);
    await screen.findByText("Spring working bee");
    fireEvent.click(screen.getByRole("button", { name: "New Event" }));
    expect(headingNamesAt(2)[0]).toBe("New Event");
    expectSoundOutline("Work Parties");
  });
});

describe("/admin/lodge-ops/lockers heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<LockersPage />);
    await screen.findByText("Locker List");
    if (state === "failed") await screen.findAllByText(/The service is unavailable/);
    expect(headingNamesAt(2)).toEqual(["New Locker", "Quick Add Lockers", "Locker List"]);
    expectSoundOutline("Lockers");
  });
});

describe("/admin/lodge-ops/lodge (the kiosk) heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<LodgeKioskPage />);
    if (state === "loaded") await screen.findByText(/^Kiosk account|^Lodge Account Settings/);
    if (state === "failed") await screen.findByText(/The service is unavailable|Failed/);
    // One lodge, so the one account is titled without a lodge.
    if (state === "loaded") expect(headingNamesAt(2)).toEqual(["Lodge Account Settings"]);
    expectSoundOutline("Lodge Kiosk");
  });
});

describe("/admin/lodge-ops/lodge-instructions heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<LodgeInstructionsPage />);
    if (state === "loaded") await screen.findAllByRole("button", { name: /Save/ });
    if (state === "failed") await screen.findByRole("button", { name: "Retry" });
    if (state === "loaded") expect(headingNamesAt(2).length).toBeGreaterThan(0);
    expectSoundOutline("Lodge Instructions");
  });
});

describe("/admin/lodge-ops/maintenance-reports heading outline (#5216)", () => {
  const TABS = [
    ["Reports", "Reported faults"],
    ["Questions", "What the form asks"],
    ["Signs", "Printed lodge signs"],
    ["Settings", "How maintenance reports work"],
  ] as const;

  it.each(TABS)("the %s tab, loaded", async (tab, title) => {
    serve("loaded");
    render(await MaintenanceReportsPage());
    const trigger = screen.getByRole("tab", { name: tab });
    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger);
    await screen.findByText(title);
    expect(headingNamesAt(2)).toEqual([title]);
    if (tab === "Reports") {
      await screen.findByText("Nothing to deal with");
      expect(headingNamesAt(3)).toEqual(["Nothing to deal with"]);
    }
    expectSoundOutline("Lodge Maintenance");
  });

  it.each(["loading", "failed"] as const)("the Reports tab, %s", async (state) => {
    serve(state);
    render(await MaintenanceReportsPage());
    if (state === "failed") await screen.findAllByText(/could not be loaded/);
    expectSoundOutline("Lodge Maintenance");
  });
});

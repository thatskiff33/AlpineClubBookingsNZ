// @vitest-environment jsdom

import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import type { AdminPendingCounts } from "@/lib/admin-pending-counts";
import { ADMIN_WORK_QUEUES, ZERO_ADMIN_PENDING_COUNTS } from "@/lib/admin-work-queues";

const SIDEBAR_COLLAPSE_STORAGE_KEY = "admin-sidebar:expanded-sections";

const allOn: FeatureFlags = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, true]),
) as FeatureFlags;

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/dashboard",
}));

import {
  AdminSidebar,
  getVisibleAdminNavSections,
} from "@/components/admin-sidebar";
import { requireCalendarDate } from "@/lib/club-time";
import { adminHref } from "@/lib/admin-hubs";

/**
 * #3123 — the club's day, first and REQUIRED on the nav exports. The rendered
 * component reads its own from `ClubTimeProvider` (mounted by the `render` above,
 * at `CLUB_TIME_TEST_ZONE`); this constant is for the direct calls to the pure
 * seams, none of which assert on the one dated href.
 */
const CLUB_DAY = requireCalendarDate("2026-07-01");

const ZERO_COUNTS: AdminPendingCounts = ZERO_ADMIN_PENDING_COUNTS;

function buildFetchMock(counts: Partial<AdminPendingCounts> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes("/api/admin/pending-counts")) {
      return { ok: true, json: async () => ({ ...ZERO_COUNTS, ...counts }) };
    }

    return { ok: true, json: async () => ({}) };
  });
}

describe("AdminSidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.stubGlobal("fetch", buildFetchMock());
  });

  it("expands sections by default and persists collapsed state", () => {
    render(<AdminSidebar features={allOn} />);

    const sectionToggle = screen.getByRole("button", {
      name: "Bookings & Beds",
    });
    expect(sectionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: "Bookings" })).not.toBeNull();

    fireEvent.click(sectionToggle);

    expect(sectionToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link", { name: "Bookings" })).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) ?? "{}",
      ),
    ).toMatchObject({ "Bookings & Beds": false });
  });

  it("restores persisted collapsed sections after mount", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ Finance: false }),
    );

    render(<AdminSidebar features={allOn} />);

    const financeToggle = screen.getByRole("button", { name: "Finance" });
    await waitFor(() =>
      expect(financeToggle.getAttribute("aria-expanded")).toBe("false"),
    );
    expect(screen.queryByRole("link", { name: "Payments" })).toBeNull();
  });

  it("fetches all badge counts with a single request", async () => {
    const fetchMock = buildFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    render(<AdminSidebar features={allOn} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/api/admin/pending-counts",
    );
  });

  it("groups setup and configuration around the setup hubs", () => {
    const section = getVisibleAdminNavSections(CLUB_DAY, allOn, undefined, true).find(
      (item) => item.label === "Setup & Configuration",
    );

    expect(section?.items.map((item) => item.label)).toEqual([
      "Setup",
      "Modules",
      // Login & Security page (#2033): sits with the other system-config
      // surfaces in Setup & Configuration.
      "Login & Security",
      "Lodges",
      "Membership & Members",
      "Site Appearance & Content",
      "Bookings Setup",
      "Integrations",
      "Notifications & Email",
      "Access Roles",
      "Export & Import",
      // Club Time Zone (CT-1 #2989): the one persisted IANA club time zone.
      // Full-Admin only, like the two entries above it.
      "Club Time Zone",
      // Club Currency & Locale (#3563, programme #3205): the one persisted
      // currency and number/date format. UNLIKE its neighbours, any admin may
      // open it (#3596) — viewing is for every admin, changing is Full Admin.
      "Club Currency & Locale",
      // Environment Safety (ENV-SAFETY 1 #3034): is this the club's live site
      // or a copy of it. Full-Admin only, like Club Time Zone above it.
      "Environment Safety",
      "Committee",
    ]);
  });

  it("keeps Environment Safety out of the sidebar for an admin who is not a Full Admin", () => {
    /*
      Same argument as the Club Time Zone case below, and it matters more here: a
      support EDITOR satisfies the /admin/environment prefix requirement on the
      matrix, so `fullAdminOnly` is the only thing keeping the entry out — and
      /api/admin/environment-safety refuses them on both verbs anyway, so showing
      it would be an offer the app cannot honour.
    */
    const scoped = {
      overview: "view" as const,
      bookings: "none" as const,
      membership: "none" as const,
      finance: "none" as const,
      lodge: "none" as const,
      content: "none" as const,
      support: "edit" as const,
    };
    expect(
      getVisibleAdminNavSections(CLUB_DAY, allOn, scoped, false).flatMap((section) =>
        section.items.map((item) => item.href),
      ),
    ).not.toContain(adminHref("environment"));
    expect(
      getVisibleAdminNavSections(CLUB_DAY, allOn, scoped, true).flatMap((section) =>
        section.items.map((item) => item.href),
      ),
    ).toContain(adminHref("environment"));
  });

  it("keeps Club Time Zone out of the sidebar for an admin who is not a Full Admin", () => {
    // The `fullAdminOnly` flag, proved rather than assumed: a support EDITOR
    // satisfies the /admin/club-time prefix requirement on the matrix, so the
    // flag is the only thing keeping the entry out — and the route refuses them
    // anyway, so showing it would be an offer the app cannot honour.
    const asSupportEditor = getVisibleAdminNavSections(
      CLUB_DAY,
      allOn,
      {
        overview: "view",
        bookings: "none",
        membership: "none",
        finance: "none",
        lodge: "none",
        content: "none",
        support: "edit",
      },
      false,
    );
    const hrefs = asSupportEditor.flatMap((section) =>
      section.items.map((item) => item.href),
    );
    expect(hrefs).not.toContain(adminHref("club-time"));
    // …and the same matrix WITH Full Admin does see it.
    expect(
      getVisibleAdminNavSections(
      CLUB_DAY,
        allOn,
        {
          overview: "view",
          bookings: "none",
          membership: "none",
          finance: "none",
          lodge: "none",
          content: "none",
          support: "edit",
        },
        true,
      ).flatMap((section) => section.items.map((item) => item.href)),
    ).toContain(adminHref("club-time"));
  });

  it("shows Club Currency & Locale to every admitted admin, Full Admin or not (#3596)", () => {
    // UNLIKE the two Full-Admin entries above: any admin may VIEW the club's
    // currency and locale (owner decision on #3596), so the entry follows the
    // page's admission rule rather than `fullAdminOnly`. The narrowest shipped
    // grid is the proof — finance at view and nothing else, holding neither
    // `support` (the area this href resolves to in the route map) nor
    // `overview` — because a matrix check on the href would hide the entry
    // from exactly the admin the page admits.
    const financeViewerOnly = {
      overview: "none" as const,
      bookings: "none" as const,
      membership: "none" as const,
      finance: "view" as const,
      lodge: "none" as const,
      content: "none" as const,
      support: "none" as const,
    };
    const hrefsFor = (
      matrix: Parameters<typeof getVisibleAdminNavSections>[2],
      fullAdmin: boolean,
    ) =>
      getVisibleAdminNavSections(CLUB_DAY, allOn, matrix, fullAdmin).flatMap(
        (section) => section.items.map((item) => item.href),
      );
    expect(hrefsFor(financeViewerOnly, false)).toContain(adminHref("club-format"));
    // Its Full-Admin neighbours stay hidden from the same admin, so the entry
    // above is shown by its own rule and not by a loosened filter.
    expect(hrefsFor(financeViewerOnly, false)).not.toContain(adminHref("club-time"));
    expect(hrefsFor(financeViewerOnly, false)).not.toContain(adminHref("environment"));
    // A Full Admin still sees it.
    expect(hrefsFor(financeViewerOnly, true)).toContain(adminHref("club-format"));
    // …and a matrix with no admin area at all does not.
    expect(
      hrefsFor(
        {
          overview: "none",
          bookings: "none",
          membership: "none",
          finance: "none",
          lodge: "none",
          content: "none",
          support: "none",
        },
        false,
      ),
    ).not.toContain(adminHref("club-format"));
  });

  it("renders the Club Currency & Locale link for a signed-in admin who is not a Full Admin (#3596)", () => {
    /*
      The rendered component, not just the pure seam above: the layout hands
      `AdminSidebar` the same matrix and Full-Admin flag the pure seam takes, so
      this is the link a finance-only admin actually meets. The two admission
      entries (`ANY_ADMIN_ADMISSION_PATHS`) are shown by the page's own rule
      (81c2b5d11); the Full-Admin neighbours stay away because the registry
      marks them `fullAdminOnly`.
    */
    render(
      <AdminSidebar
        features={allOn}
        permissionMatrix={{
          overview: "none",
          bookings: "none",
          membership: "none",
          finance: "view",
          lodge: "none",
          content: "none",
          support: "none",
        }}
        isFullAdmin={false}
      />,
    );
    // #108: rendered with no `panels`, so the full menu this test is about.
    expect(
      screen
        .getByRole("link", { name: "Club Currency & Locale" })
        .getAttribute("href"),
    ).toBe(adminHref("club-format"));
    expect(
      screen.getByRole("link", { name: "AI Diagnostics" }).getAttribute("href"),
    ).toBe(adminHref("ai-diagnostics"));
    expect(
      screen.queryByRole("link", { name: "Club Time Zone" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Environment Safety" }),
    ).toBeNull();
  });

  it("owns Lobby Display once under Lodge Operations and keeps General intact", () => {
    const sections = getVisibleAdminNavSections(CLUB_DAY, allOn, undefined, true);
    const lodgeOperations = sections.find(
      (section) => section.label === "Lodge Operations",
    );
    const lobbyDisplayEntries = sections.flatMap((section) =>
      section.items.filter((item) => item.href === adminHref("display")),
    );
    const generalEntries = sections
      .filter((section) => section.label === undefined)
      .flatMap((section) => section.items.map((item) => item.label));

    expect(lodgeOperations?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          href: adminHref("display"),
          label: "Lobby Display",
        }),
      ]),
    );
    expect(lobbyDisplayEntries).toHaveLength(1);
    expect(generalEntries).toEqual(["Admin Dashboard"]);
  });

  it("hides Lobby Display with Lodge Operations and restores its persisted state", () => {
    render(<AdminSidebar features={allOn} />);

    const sectionToggle = screen.getByRole("button", {
      name: "Lodge Operations",
    });
    expect(sectionToggle.tagName).toBe("BUTTON");
    expect(sectionToggle.getAttribute("type")).toBe("button");
    expect(sectionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: "Lobby Display" })).not.toBeNull();

    fireEvent.click(sectionToggle);

    expect(sectionToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link", { name: "Lobby Display" })).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) ?? "{}",
      ),
    ).toMatchObject({ "Lodge Operations": false });

    fireEvent.click(sectionToggle);

    expect(sectionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: "Lobby Display" })).not.toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) ?? "{}",
      ),
    ).toMatchObject({ "Lodge Operations": true });
  });

  it("keeps Lobby Display hidden when its module is off", () => {
    const lobbyDisplayOff = { ...allOn, lobbyDisplay: false } as FeatureFlags;
    const sections = getVisibleAdminNavSections(
      CLUB_DAY,
      lobbyDisplayOff,
      undefined,
      true,
    );

    expect(
      sections
        .flatMap((section) => section.items)
        .some((item) => item.href === adminHref("display")),
    ).toBe(false);
    expect(
      sections.some((section) => section.label === "Lodge Operations"),
    ).toBe(true);
  });

  it("retires lodge-scoped Chores/Lockers/Seasons from the sidebar — reached via the lodge hub (#130)", () => {
    const sections = getVisibleAdminNavSections(CLUB_DAY, allOn);
    const allLabels = sections.flatMap((section) =>
      section.items.map((item) => item.label),
    );
    // Multi-lodge core (ADR-005): these are lodge-scoped editors, reached as
    // Configure cards under /admin/lodges/[id], not standalone sidebar entries.
    expect(allLabels).not.toContain("Chores");
    expect(allLabels).not.toContain("Lockers");
    expect(allLabels).not.toContain("Hut Fees & Seasons");
    // The single Lodges entry remains the way in.
    expect(allLabels).toContain("Lodges");
    // Unrelated retirement still holds.
    expect(allLabels).not.toContain("Booking Messages");
  });

  it("shows the consolidated Fees link on bookings OR finance view, hides it for neither (#1933, E7)", () => {
    const matrix = (over: Partial<Record<string, "none" | "view" | "edit">>) => ({
      overview: "none", bookings: "none", membership: "none", finance: "none",
      lodge: "none", content: "none", support: "none", ...over,
    }) as Parameters<typeof getVisibleAdminNavSections>[2];
    const feesVisible = (m: Parameters<typeof getVisibleAdminNavSections>[2]) =>
      getVisibleAdminNavSections(CLUB_DAY, allOn, m)
        .flatMap((section) => section.items.map((item) => item.href))
        .includes(adminHref("fees"));

    expect(feesVisible(matrix({ bookings: "view" }))).toBe(true);
    expect(feesVisible(matrix({ finance: "view" }))).toBe(true);
    expect(feesVisible(matrix({ bookings: "edit" }))).toBe(true);
    expect(feesVisible(matrix({ finance: "edit" }))).toBe(true);
    // Neither bookings nor finance → no Fees link, and the old fee-configuration
    // link is gone entirely.
    expect(feesVisible(matrix({ membership: "edit" }))).toBe(false);
    const membershipOnly = getVisibleAdminNavSections(CLUB_DAY, allOn, matrix({ membership: "edit" }))
      .flatMap((section) => section.items.map((item) => item.href));
    expect(membershipOnly).not.toContain("/admin/fee-configuration");
  });

  it("keeps pending family group requests visible while Members is collapsed", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ Members: false }),
    );
    vi.stubGlobal("fetch", buildFetchMock({ familyRequests: 2 }));

    render(<AdminSidebar features={allOn} />);

    const membersToggle = screen.getByRole("button", { name: "Members" });
    await waitFor(() =>
      expect(membersToggle.getAttribute("aria-expanded")).toBe("false"),
    );

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Family Groups/ }),
    ).not.toBeNull();
    expect(screen.getByText("2")).not.toBeNull();
  });

  it("surfaces queued public booking requests in Needs Attention", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ "Bookings & Beds": false }),
    );
    vi.stubGlobal("fetch", buildFetchMock({ publicBookingRequests: 3 }));

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Booking Requests/ }),
    ).not.toBeNull();
    expect(screen.getByText("3")).not.toBeNull();
  });

  it("combines internal review, change request, and public queue counts on the Booking Requests badge", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ "Bookings & Beds": false }),
    );
    vi.stubGlobal(
      "fetch",
      buildFetchMock({
        bookingReviews: 2,
        lockedPeriodChangeRequests: 1,
        publicBookingRequests: 3,
      }),
    );

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Booking Requests/ }),
    ).not.toBeNull();
    expect(screen.getByText("6")).not.toBeNull();
  });

  it("surfaces unpaid finished stays in Needs Attention with the dashboard deep link", async () => {
    vi.stubGlobal("fetch", buildFetchMock({ unpaidFinishedStays: 5 }));

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    const link = screen.getByRole("link", { name: /Unpaid Finished Stays/ });
    // Same deep link as the dashboard attention card (#1709/#1731): the
    // bookings list pre-filtered by the shared unpaid-finished-stays helper.
    /*
      The frozen test instant is noon on 1 July in the provider's zone, so the
      cutoff is that day. Written as a literal rather than derived from a helper
      on purpose: the previous form computed it with the very environment-zone
      helper this link stopped using (#3123), so it agreed with both the old
      behaviour and the new one and could not tell them apart. What the club's
      zone — not the container's — decides this cutoff is asserted under a zone
      the environment does NOT hold, in
      `admin-sidebar-club-time.test.tsx`.
    */
    expect(link.getAttribute("href")).toBe(
      `${adminHref("bookings")}?unpaid=finished&checkOutTo=2026-07-01`,
    );
    expect(screen.getByText("5")).not.toBeNull();
  });

  it("hides the unpaid finished stays link while nothing is owing", async () => {
    const fetchMock = buildFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    render(<AdminSidebar features={allOn} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(
      screen.queryByRole("link", { name: /Unpaid Finished Stays/ }),
    ).toBeNull();
  });

  it("surfaces unsettled stay additions in Needs Attention with the dashboard deep link (#1723)", async () => {
    vi.stubGlobal(
      "fetch",
      buildFetchMock({
        unsettledAdditionalFinishedStays: 4,
        // #2350: the upcoming half is counted too, and the badge sums the pair.
        unsettledAdditionalUpcomingStays: 3,
      }),
    );

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    const link = screen.getByRole("link", { name: /Unpaid Stay Additions/ });
    // Same deep link as the "Bookings With Unpaid Additions" dashboard card:
    // the bookings list pre-filtered by the shared additionalOwed helper in
    // unpaid-finished-stays.ts, with no date bound so both halves are listed.
    expect(link.getAttribute("href")).toBe(
      `${adminHref("bookings")}?additionalOwed=owed`,
    );
    expect(screen.getByText("7")).not.toBeNull();
  });

  // #2350: an upcoming stay with an uncollected addition is a queue item on its
  // own — before this the badge only ever counted stays that had already ended.
  it("counts an upcoming stay with an unpaid addition on its own", async () => {
    vi.stubGlobal(
      "fetch",
      buildFetchMock({ unsettledAdditionalUpcomingStays: 2 }),
    );

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Unpaid Stay Additions/ }),
    ).not.toBeNull();
    expect(screen.getByText("2")).not.toBeNull();
  });

  it("hides the unpaid stay additions link while nothing is owing", async () => {
    const fetchMock = buildFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    render(<AdminSidebar features={allOn} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(
      screen.queryByRole("link", { name: /Unpaid Stay Additions/ }),
    ).toBeNull();
  });

  it("shows unassigned hut leader dates in Needs Attention", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ "Lodge Operations": false }),
    );
    vi.stubGlobal("fetch", buildFetchMock({ unassignedHutLeaderDates: 4 }));

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(screen.getByRole("link", { name: /Hut Leaders/ })).not.toBeNull();
    expect(screen.getByText("4")).not.toBeNull();
  });

  it("surfaces pending account deletion requests in Needs Attention", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ "Monitoring & Support": false }),
    );
    vi.stubGlobal("fetch", buildFetchMock({ deletionRequests: 2 }));

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Deletion Requests/ }),
    ).not.toBeNull();
    expect(screen.getByText("2")).not.toBeNull();
  });

  it("merges self-service and admin-initiated deletion counts on the Deletion Requests badge (#1938)", async () => {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      JSON.stringify({ "Monitoring & Support": false }),
    );
    // Self-service PENDING (3) + admin-initiated DELETE REQUESTED (2) = 5.
    vi.stubGlobal(
      "fetch",
      buildFetchMock({ deletionRequests: 3, memberDeleteRequests: 2 }),
    );

    render(<AdminSidebar features={allOn} />);

    await waitFor(() =>
      expect(screen.getByText("Needs Attention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: /Deletion Requests/ }),
    ).not.toBeNull();
    expect(screen.getByText("5")).not.toBeNull();
  });

  it("keeps a Needs Attention queue's own name when that link opens a named page", () => {
    const labels = (hutLeaderLabel?: string) => {
      const attention = getVisibleAdminNavSections(
        CLUB_DAY,
        allOn,
        undefined,
        true,
        hutLeaderLabel,
      ).find((section) => section.label === "Needs Attention");
      return new Map(attention?.items.map((item) => [item.href, item.label]));
    };

    const ownNames = labels();
    // These three queues sit on a page path and are named differently from
    // that page. The label step must not replace them with the page's name.
    for (const key of [
      "xero-silent-webhook",
      "alpine-server-version",
      "manual-refund-tasks",
    ]) {
      const queue = ADMIN_WORK_QUEUES.find((item) => item.key === key);
      expect(queue?.key).toBe(key);
      expect(ownNames.get(queue!.href(CLUB_DAY))).toBe(queue!.label);
    }
    const hutLeaders = ADMIN_WORK_QUEUES.find((item) => item.key === "hut-leaders");
    expect(labels("Warden").get(hutLeaders!.href(CLUB_DAY))).toBe("Wardens");
  });

  it("labels the membership cancellation queue as Cancellation Requests", () => {
    const section = getVisibleAdminNavSections(CLUB_DAY, allOn).find(
      (item) => item.label === "Members",
    );

    expect(section?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          href: adminHref("membership-cancellations"),
          label: "Cancellation Requests",
        }),
      ]),
    );
  });
});

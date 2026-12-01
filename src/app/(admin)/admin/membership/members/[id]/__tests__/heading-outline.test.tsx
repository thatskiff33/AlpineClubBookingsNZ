// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
// The season shell, not bare Testing Library: the page names the club's season
// and reads its zone, and both providers throw when they are not mounted.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-season-render";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memberSectionStorageKeys } from "@/lib/admin-member-detail-helpers";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The member page's heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the member's name is the h1, each collapsible group a level
 * 2 under it, each card inside a group a level 3, and a card's own sections a
 * level 4. While the member loads, and when the member cannot be shown, the
 * page's own name is the h1, out of sight. The page and every card render for
 * real; only the session, the router and the API are answered here.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view", fullAdmin: true }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        canLogin: true,
        accessRoles: officer.fullAdmin ? [{ role: "ADMIN" }] : [],
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: officer.membership,
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

// One router and one query for every render, as Next's are (#5295).
const navigation = vi.hoisted(() => ({
  router: { replace: vi.fn(), push: vi.fn(), refresh: vi.fn() },
  search: new URLSearchParams(),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/membership/members/member-1",
  useRouter: () => navigation.router,
  useSearchParams: () => navigation.search,
}));

import MemberDetailPage from "../page";

const CHAIR = {
  id: "role-chair",
  key: "chair",
  name: "Chair",
  description: null,
  contactEmail: null,
  isActive: true,
  sortOrder: 0,
  assignmentCount: 1,
};

const CHAIR_ASSIGNMENT = {
  id: "assignment-chair",
  memberId: "member-1",
  committeeRoleId: CHAIR.id,
  blurb: null,
  sortOrder: 0,
  published: true,
  showPhone: false,
  contactable: false,
  contactEmailMode: "ROLE",
  contactEmailOverride: null,
  isActive: true,
  assignedByMemberId: null,
  createdAt: "2026-05-01T00:00:00.000Z",
  updatedAt: "2026-05-01T00:00:00.000Z",
  committeeRole: CHAIR,
  member: {
    id: "member-1",
    firstName: "Alice",
    lastName: "Smith",
    email: "alice@example.com",
    phone: null,
    role: "MEMBER",
    active: true,
    displayName: "Alice Smith",
  },
  assignedBy: null,
};

function adminMember() {
  return {
    id: "member-1",
    firstName: "Alice",
    lastName: "Smith",
    email: "alice@example.com",
    phoneCountryCode: "64",
    phoneAreaCode: "27",
    phoneNumber: "4224115",
    dateOfBirth: "1990-01-15T00:00:00.000Z",
    role: "MEMBER",
    accessRoles: ["USER"],
    ageTier: "ADULT",
    financeAccessLevel: "NONE",
    active: true,
    forcePasswordChange: false,
    xeroContactId: null as string | null,
    joinedDate: "2024-05-01T00:00:00.000Z",
    createdAt: "2024-05-01T00:00:00.000Z",
    canLogin: true,
    requiresInduction: false,
    cancelledAt: null,
    archivedAt: null,
    comments: null,
    parentMemberId: null,
    parent: null,
    parentLinks: [],
    xeroContactGroupsLoaded: true,
    xeroContactGroups: [],
    inheritEmailFromId: null,
    inheritEmailFrom: null,
    familyGroups: [{ id: "fg-1", name: "Smith Family" }],
    billingFamilyGroupId: null,
    familyBillingMode: "BILL_FAMILY_VIA_BILLING_MEMBER",
    currentSeasonYear: 2026,
    seasonalMembershipAssignments: [],
    committeeAssignments: [CHAIR_ASSIGNMENT],
    subscriptions: [],
    bookings: [],
    promoCodes: [],
    auditLogs: [],
    deleteEligibility: { eligible: true, blockers: [], checkedAt: "2026-05-24T00:00:00.000Z" },
    lifecycleActionRequests: [],
    openCancellationRequest: null,
    stats: { totalBookings: 3, totalSpendCents: 12000, lastStay: null },
    dependents: [],
    streetAddressLine1: "1 Main Road",
    streetAddressLine2: null,
    streetCity: "Example",
    streetRegion: "Waikato",
    streetPostalCode: "3420",
    streetCountry: "NZ",
    postalAddressLine1: "1 Main Road",
    postalAddressLine2: null,
    postalCity: "Example",
    postalRegion: "Waikato",
    postalPostalCode: "3420",
    postalCountry: "NZ",
  };
}

type Answer = () => Response | Promise<Response>;

const FULL_TYPE = {
  id: "type-full",
  key: "FULL",
  name: "Full",
  description: null,
  isActive: true,
  isBuiltIn: true,
  bookingBehavior: "MEMBER_RATE",
  subscriptionBehavior: "REQUIRED",
  sortOrder: 0,
};

const NO_BOOKINGS = { count: 0, truncatedCount: 0, list: [] };

/** What previewing a move onto {@link FULL_TYPE} answers: nothing affected. */
const SEASONAL_PREVIEW = {
  seasonYear: 2026,
  applyFrom: null,
  previousAssignment: null,
  newMembershipType: FULL_TYPE,
  resultingBookingBehavior: "MEMBER_RATE",
  resultingSubscriptionBehavior: "REQUIRED",
  behaviorChanged: false,
  bookingBehaviorChanged: false,
  subscriptionBehaviorChanged: false,
  newSubscriptionCategory: null,
  subscriptionCategoryChanged: false,
  affectedCounts: { futureConfirmedBookings: 0, draftBookings: 0, waitlistRecords: 0 },
  futureConfirmedBookings: NO_BOOKINGS,
  draftBookings: NO_BOOKINGS,
  waitlistRecords: NO_BOOKINGS,
  currentSeasonSubscription: {
    seasonYear: 2026,
    status: "NOT_INVOICED",
    hasInvoice: false,
    xeroInvoiceNumber: null,
    paidAt: null,
  },
  subscriptionHistory: { totalRecords: 0, recent: [] },
  previewToken: "token-1",
};

const TWO_LODGES = [
  { id: "lodge-1", name: "Top Hut", active: true },
  { id: "lodge-2", name: "Low Hut", active: true },
];

/**
 * The member's own read answers through `member`; every read a card makes for
 * itself answers through `cards`, with `lodges` the club's lodge list and
 * `membershipTypes` the types the Seasonal Membership card offers.
 */
function serve(
  member: Answer,
  {
    cards = ok,
    lodges = TWO_LODGES,
    membershipTypes = [],
  }: { cards?: Answer; lodges?: unknown[]; membershipTypes?: unknown[] } = {},
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/admin/members/member-1") {
        const gate = await member();
        return gate.ok ? Response.json(adminMember()) : gate;
      }
      const gate = await cards();
      if (!gate.ok) return gate;
      if (url === "/api/admin/members/member-1/credits") {
        return Response.json({ balanceCents: 4050, history: [], pendingRequests: [] });
      }
      if (url === "/api/admin/lodges") return Response.json({ lodges });
      if (url.endsWith("/lodge-access")) return Response.json({ lodgeAccess: [] });
      if (url.endsWith("/family-tree")) {
        return Response.json({
          root: { id: "member-1", name: "Alice Smith" },
          roots: [],
          memberCount: 1,
          generationSpan: 1,
          truncated: false,
          truncatedReason: null,
          hasDerivedRelationships: false,
        });
      }
      if (url.endsWith("/seasonal-membership/preview")) return Response.json({ preview: SEASONAL_PREVIEW });
      if (url.startsWith("/api/admin/membership-types")) return Response.json({ membershipTypes });
      if (url.startsWith("/api/admin/committee/roles")) return Response.json({ roles: [CHAIR] });
      if (url === "/api/admin/xero/status") return Response.json({ connected: false, features: {} });
      if (url.startsWith("/api/admin/access-roles")) return Response.json({ roles: [] });
      return Response.json({});
    }),
  );
}

const pending: Answer = () => new Promise<Response>(() => {});
const ok: Answer = () => Response.json({});
const down: Answer = () => Response.json({ error: "Unavailable" }, { status: 500 });

beforeEach(() => {
  window.localStorage.clear();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

/** Let every read already in flight answer, and the page draw the answer. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  // Let a card's read still in flight settle before the tree goes away.
  await settle();
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
  officer.fullAdmin = true;
});

async function renderPage({ open = false }: { open?: boolean } = {}) {
  if (open) {
    for (const key of Object.values(memberSectionStorageKeys)) window.localStorage.setItem(key, "true");
  }
  const params = Promise.resolve({ id: "member-1" });
  await params;
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading route params...</div>}>
        <MemberDetailPage params={params} />
      </Suspense>,
    );
  });
}

const PAGE_NAME = "Member";
const MEMBER_NAME = "Alice Smith";
const GROUPS = [
  "Contact & Personal",
  "Account & Access",
  "Family",
  "Membership",
  "Finance",
  "Committee",
  "History & Activity",
  "Lifecycle & Deletion",
];
const FAMILY_CARDS = ["Family treeRead-only", "Parent Links", "Partner", "Dependents"];
const MEMBERSHIP_CARDS = ["Seasonal Membership", "Subscription History"];
const FINANCE_CARDS = ["Account Credit", "Promo Codes"];
const FULL_ADMIN_CARDS = ["Merge a duplicate profile", "Subject access report"];

/** Each group is a level 2; a collapsed group's heading also carries its one-line preview. */
function expectGroupsAtLevelTwo() {
  const groups = headingNamesAt(2);
  expect(groups).toHaveLength(GROUPS.length);
  GROUPS.forEach((title, index) => expect(groups[index].startsWith(title)).toBe(true));
}

describe("/admin/membership/members/[id] heading outline (#5216)", () => {
  it("while the member loads", async () => {
    serve(pending);
    await renderPage();
    expect(screen.getByText("Loading member details...")).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(PAGE_NAME);
  });

  it.each([
    ["was not found", 404, "Member not found"],
    ["failed to load", 500, "Failed to load member"],
  ])("the member %s", async (_what, status, message) => {
    serve(() => Response.json({ error: "Unavailable" }, { status }));
    await renderPage();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline(PAGE_NAME);
  });

  it("loaded, with every group collapsed", async () => {
    serve(ok);
    await renderPage();
    await screen.findByRole("heading", { level: 1, name: MEMBER_NAME });
    expectGroupsAtLevelTwo();
    expect(headingNamesAt(3)).toEqual([]);
    expectSoundOutline(MEMBER_NAME);
  });

  it("with every group open, for a Full Admin", async () => {
    serve(ok);
    await renderPage({ open: true });
    await screen.findByRole("heading", { name: "Lodge Access" });
    await screen.findByRole("heading", { level: 4, name: CHAIR.name });
    expectGroupsAtLevelTwo();
    expect(headingNamesAt(3)).toEqual([
      "Photo",
      "Lodge Access",
      ...FAMILY_CARDS,
      ...MEMBERSHIP_CARDS,
      ...FINANCE_CARDS,
      "Committee Assignments",
      "Lifecycle",
      "Member Deletion",
      ...FULL_ADMIN_CARDS,
    ]);
    expect(headingNamesAt(4)).toEqual([CHAIR.name]);
    expectSoundOutline(MEMBER_NAME);
  });

  it("with every group open, for a view-only officer who is not a Full Admin", async () => {
    officer.membership = "view";
    officer.fullAdmin = false;
    serve(ok);
    await renderPage({ open: true });
    await screen.findByRole("heading", { name: "Lodge Access" });
    expectGroupsAtLevelTwo();
    expect(headingNamesAt(3)).toEqual([
      "Photo",
      "Lodge Access",
      ...FAMILY_CARDS,
      ...MEMBERSHIP_CARDS,
      ...FINANCE_CARDS,
      "Committee Assignments",
      "Lifecycle",
      "Member Deletion",
    ]);
    expectSoundOutline(MEMBER_NAME);
  });

  it("at a club with one lodge, where the Lodge Access card is not drawn", async () => {
    serve(ok, { lodges: TWO_LODGES.slice(0, 1) });
    await renderPage({ open: true });
    await screen.findByRole("heading", { level: 4, name: CHAIR.name });
    // The card draws nothing while the lodge list loads too, so let the list
    // settle on its one lodge before reading the outline.
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/admin/lodges"));
    await settle();
    expectGroupsAtLevelTwo();
    expect(headingNamesAt(3)).not.toContain("Lodge Access");
    expectSoundOutline(MEMBER_NAME);
  });

  it("when every card's own read failed", async () => {
    serve(ok, { cards: down });
    await renderPage({ open: true });
    await screen.findByText("Failed to load the family tree");
    await screen.findByText("Failed to load credits");
    expectGroupsAtLevelTwo();
    // The lodge list failed too, and the card says so under its own heading.
    expect(headingNamesAt(3)).toContain("Lodge Access");
    expectSoundOutline(MEMBER_NAME);
  });

  it("with a seasonal membership change previewed", async () => {
    serve(ok, { membershipTypes: [FULL_TYPE] });
    await renderPage({ open: true });
    // The member has no assignment this season, so the one active type is
    // already the target and the change can be previewed as it stands.
    const preview = await screen.findByRole("button", { name: "Preview" });
    await waitFor(() => expect(preview).not.toBeDisabled());
    fireEvent.click(preview);
    await screen.findByRole("heading", { level: 4, name: "Future confirmed" });
    expect(headingNamesAt(4)).toEqual(["Future confirmed", "Draft bookings", "Waitlist records", CHAIR.name]);
    expectSoundOutline(MEMBER_NAME);
  });

  it("with the committee assignment form open", async () => {
    serve(ok);
    await renderPage({ open: true });
    const add = await screen.findByRole("button", { name: "Add Assignment" });
    await waitFor(() => expect(add).not.toBeDisabled());
    fireEvent.click(add);
    expect(headingNamesAt(4)).toEqual(["Add Assignment", CHAIR.name]);
    expectSoundOutline(MEMBER_NAME);
  });
});

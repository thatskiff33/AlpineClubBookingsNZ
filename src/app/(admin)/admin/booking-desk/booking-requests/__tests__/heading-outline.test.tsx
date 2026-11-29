// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";
import BookingRequestsPage from "@/app/(admin)/admin/booking-desk/booking-requests/page";

/**
 * Booking Requests' heading outline on every tab (#5216, `INV-PUB-006`): the
 * page's "Booking Requests" h1, and each queue's request cards a level 2 under
 * it — the tabs are not headings, and the embedded queues draw no h1 of their
 * own. The four real queue panels render, each from a one-row page of its API.
 */

const navigation = vi.hoisted(() => {
  const replace = vi.fn();
  return { search: "", router: { replace, push: vi.fn(), refresh: vi.fn() } };
});
const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/booking-desk/booking-requests",
  useRouter: () => navigation.router,
  useSearchParams: () => new URLSearchParams(navigation.search),
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
  ClubIdentityProvider: ({ children }: { children: ReactNode }) => children,
}));

const ADA = { id: "m-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" };

const APPROVAL = {
  id: "booking-1",
  checkIn: "2026-08-10",
  checkOut: "2026-08-12",
  status: "AWAITING_REVIEW",
  finalPriceCents: 12000,
  memberReviewJustification: "No adult host is available.",
  adminReviewStatus: "PENDING",
  adminReviewNotes: null,
  adminReviewedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  noEmails: false,
  member: { id: "member-1", firstName: "Riley", lastName: "Chen", email: "riley@example.org" },
  adminReviewedBy: null,
  guests: [],
};

const CHANGE_REQUEST = {
  id: "req-1",
  bookingId: "bk-1",
  requestedByMemberId: ADA.id,
  status: "REQUESTED",
  requestedChanges: { requested: { summary: "check-out to 2026-08-14" } },
  reason: "Weather closed the road.",
  adminNotes: null,
  internalNotes: null,
  reviewedAt: null,
  createdAt: "2026-06-23T10:00:00.000Z",
  requestedBy: ADA,
  reviewedBy: null,
  linkedModification: null,
  booking: {
    id: "bk-1",
    checkIn: "2026-08-10T00:00:00.000Z",
    checkOut: "2026-08-12T00:00:00.000Z",
    status: "CONFIRMED",
    finalPriceCents: 12000,
    member: { ...ADA, firstName: "Grace", lastName: "Hopper" },
    payment: null,
  },
};

const EXCEPTION = {
  source: "MODIFICATION",
  id: "exc-1",
  status: "REQUESTED",
  createdAt: "2026-06-01T10:00:00.000Z",
  version: 3,
  bookingId: "bk-1",
  lodgeId: "lodge-1",
  requestedBy: { ...ADA, firstName: "Mere", lastName: "Tane" },
  reviewedBy: null,
  reviewedAt: null,
  memberMessage: "Please allow the one-night stay.",
  proposalHash: "abc",
  aggregateCapacityMode: "HOLD",
  reasonCodes: ["MINIMUM_STAY"],
  policyRefs: [
    { reasonCode: "MINIMUM_STAY", policyId: "pol-1", policyVersion: 1, capacityMode: "HOLD" },
  ],
  affectedNights: ["2026-08-01"],
  proposedCheckIn: "2026-08-01",
  proposedCheckOut: "2026-08-02",
  proposedGuestCount: 1,
  adminNotes: null,
  internalNotes: null,
  createdBookingId: null,
  attemptCount: 1,
  conflictCount: 0,
  lastConflictAt: null,
  lastConflictReason: null,
  supersededByRequestId: null,
  summary: "check-out to 2026-08-02",
};

const PUBLIC_REQUEST = {
  id: "public-1",
  type: "GENERAL",
  status: "NEW",
  schoolName: null,
  cateringPreference: null,
  teachers: [],
  linkedGuestMembers: [],
  contactFirstName: "Tama",
  contactLastName: "Rangi",
  contactEmail: "tama@example.com",
  contactPhone: null,
  checkIn: "2026-08-01",
  checkOut: "2026-08-03",
  guests: [],
  message: null,
  indicativePriceCents: null,
  priceCents: null,
  verifiedAt: null,
  pricedAt: null,
  pricedByMemberId: null,
  pricedByMemberName: null,
  reviewedAt: null,
  reviewedByMemberId: null,
  reviewedByMemberName: null,
  declineReason: null,
  convertedBookingId: null,
  attendeesConfirmedAt: null,
  convertedMemberId: null,
  lodgeName: null,
  heldBookingId: null,
  acceptedQuoteOptionId: null,
  acceptedPriceCents: null,
  acceptedAt: null,
  responseMessage: null,
  responseMessageAt: null,
  latestQuote: null,
  createdAt: "2026-06-01T00:00:00.000Z",
};

const QUEUES = {
  approvals: { route: "/api/admin/booking-reviews", row: APPROVAL, card: "Riley Chen" },
  changes: { route: "/api/admin/booking-change-requests", row: CHANGE_REQUEST, card: "Grace Hopper" },
  exceptions: { route: "/api/admin/booking-exception-requests", row: EXCEPTION, card: "Mere Tane" },
  public: { route: "/api/admin/booking-requests", row: PUBLIC_REQUEST, card: "Tama Rangi" },
} as const;

/** Every queue answers with one page of `rows`; anything else answers `{}`. */
function serve(rows: "one" | "none") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const { pathname } = new URL(String(input), "http://localhost");
      const queue = Object.values(QUEUES).find((entry) => entry.route === pathname);
      if (!queue) return Response.json({});
      const data = rows === "one" ? [queue.row] : [];
      return Response.json({ data, page: 1, pageSize: 25, total: data.length, totalPages: 1 });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  navigation.search = "";
  access.canEdit = true;
});

const H1 = "Booking Requests";
const TABS = Object.keys(QUEUES) as (keyof typeof QUEUES)[];

describe("/admin/booking-desk/booking-requests heading outline (#5216)", () => {
  it("before the officer's edit access is known", () => {
    access.canEdit = undefined;
    serve("none");
    render(<BookingRequestsPage />);
    expectSoundOutline(H1);
  });

  it.each(TABS.flatMap((tab) => [
    [tab, "an officer who can edit", true],
    [tab, "a view-only officer", false],
  ] as const))("the %s tab with a request, for %s", async (tab, _who, canEdit) => {
    access.canEdit = canEdit;
    navigation.search = `tab=${tab}`;
    serve("one");
    render(<BookingRequestsPage />);

    expect(
      await screen.findByRole("heading", { level: 2, name: QUEUES[tab].card }),
    ).toBeInTheDocument();
    expectSoundOutline(H1);
  });

  it.each(TABS)("the %s tab, empty", async (tab) => {
    navigation.search = `tab=${tab}`;
    serve("none");
    render(<BookingRequestsPage />);
    await screen.findAllByText(/No .*(found|requests|exceptions)|Nothing/i);
    expectSoundOutline(H1);
  });
});

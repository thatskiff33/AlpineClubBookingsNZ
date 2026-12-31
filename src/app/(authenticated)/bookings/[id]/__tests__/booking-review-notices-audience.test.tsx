import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { BookingReviewNotices } from "../_components/booking-review-notices";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";
import { bookingReviewNoticesFor } from "../_lib/booking-detail-review-notices";
import { resolveBookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BoundClubTime } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { ADULT_SUPERVISION_REVIEW_REASON, adultSupervisionReviewReason } from "@/lib/booking-review";

/**
 * ALP-1275, ALP-1318: the booking page shows a guest only what concerns their
 * stay. The page's own viewer rule, builder and component run together, so what
 * is read here is what reaches that viewer's browser.
 */
const OWNER_ID = "owner-1";
const GUEST_ID = "guest-1";
const REASON = "Words the owner wrote";
const REPLY = "Words the club wrote";
const REVIEW_REASON = "Words saved with the review";
const REVIEW_NOTE = "Words the officer wrote";

const CHANGE_REQUESTS = [
  {
    id: "locked",
    status: "REJECTED",
    reason: REASON,
    adminNotes: REPLY,
    createdAt: new Date("2026-06-20T00:00:00.000Z"),
    reviewedAt: new Date("2026-06-21T00:00:00.000Z"),
    requestedChanges: {
      requested: {
        checkOut: "2026-06-30",
        addGuests: [{ firstName: "Nova", lastName: "Newcomer" }],
        removeGuests: [{ id: "g-9", firstName: "Lee", lastName: "Leaver" }],
        guestStayRanges: [],
        requestedEffectiveDate: null,
        summary: "check-out to 2026-06-30; add Nova Newcomer; remove Lee Leaver",
      },
    },
  },
];

/** The stored reason names the nights a child is alone (ALP-1353). */
const NAMES_NIGHTS = adultSupervisionReviewReason(["2026-07-04"], CLUB_FORMAT_TEST);

const BOOKING = {
  status: "PAID",
  memberId: OWNER_ID,
  member: { id: OWNER_ID, firstName: "Ada", lastName: "Owner" },
  organisationId: null,
  organisation: null,
  // The owner stays on their own booking as a guest too.
  guests: [{ memberId: OWNER_ID }, { memberId: GUEST_ID }, { memberId: "readonly-1" }],
  createdBy: null,
  requiresAdminReview: true,
  adminReviewReason: NAMES_NIGHTS,
  adminReviewNotes: REVIEW_NOTE,
  memberReviewJustification: REVIEW_REASON,
  changeRequests: CHANGE_REQUESTS,
};

const club = { instantDate: () => "20 Jun 2026" } as unknown as BoundClubTime;

type Decision = "APPROVED" | "REJECTED";
type Row = { status?: string; deletedAt?: Date | null };

function pageFor(id: string, role = "USER", adminReviewStatus: Decision | "PENDING" = "APPROVED", row: Row = {}, canModify = false) {
  const booking = { ...BOOKING, deletedAt: null, adminReviewStatus, ...row } as never;
  const session = {
    user: { id, role: role === "ADMIN" ? "ADMIN" : "MEMBER", accessRoles: [{ role }] },
  } as never;
  const viewer = resolveBookingDetailViewer({ session, booking });
  const notices = bookingReviewNoticesFor(booking, viewer);
  const html = renderToStaticMarkup(
    <BookingReviewNotices
      booking={notices}
      club={club}
      viewer={viewer}
      access={{ canCancel: false, canModify } as BookingDetailEditAccess}
    />,
  );
  return { html, data: JSON.stringify(notices) };
}

const READS_EVERYTHING: [string, string, string][] = [
  ["the owner, who is also a guest on the booking", OWNER_ID, "USER"],
  ["a Booking Officer", "officer-1", "ADMIN_BOOKINGS"],
  ["a Full Admin", "admin-1", "ADMIN"],
  ["a read-only admin who is also a guest", "readonly-1", "ADMIN_READONLY"],
];

describe("the booking page shows a guest only what concerns their stay (ALP-1275)", () => {
  it("shows a linked guest what was asked for and its status", () => {
    const { html } = pageFor(GUEST_ID);
    expect(html).toContain("check-out to 2026-06-30; add 1 guest; remove 1 guest");
    expect(html).toContain("Rejected");
    expect(html).toContain("Submitted 20 Jun 2026");
    expect(html).toContain(ADULT_SUPERVISION_REVIEW_REASON);
  });

  it.each([REASON, REPLY, REVIEW_REASON, NAMES_NIGHTS, "Newcomer", "Leaver"])("gives a linked guest a page without: %s", (text) => {
    const { html, data } = pageFor(GUEST_ID);
    expect(data).not.toContain(text);
    expect(html).not.toContain(text);
  });

  it.each(READS_EVERYTHING)("shows %s everything", (_label, id, role) => {
    const { html } = pageFor(id, role);
    for (const text of [
      "check-out to 2026-06-30; add Nova Newcomer; remove Lee Leaver",
      "Rejected",
      REASON,
      "What the club said",
      REPLY,
      REVIEW_REASON,
      NAMES_NIGHTS,
    ]) {
      expect(html).toContain(text);
    }
  });

  describe.each([["the owner", OWNER_ID], ["a linked guest", GUEST_ID]])("a review nobody decided, read by %s (ALP-1356)", (_label, id) => {
    const reason = id === GUEST_ID ? ADULT_SUPERVISION_REVIEW_REASON : NAMES_NIGHTS;
    const ENDED = "This booking ended before an admin reviewed it.";
    const WAITING = "Awaiting admin review.";
    const AMEND = "You can amend the booking";

    it.each<[string, Row]>([
      ["cancelled", { status: "CANCELLED" }],
      ["bumped", { status: "BUMPED" }],
      ["deleted", { deletedAt: new Date("2026-06-30T00:00:00.000Z") }],
    ])("says a %s booking ended first, and promises no decision", (_ending, row) => {
      const { html } = pageFor(id, "USER", "PENDING", row, true);
      expect(html).toContain(ENDED);
      expect(html).not.toContain(reason);
      expect(html).not.toContain(WAITING);
      expect(html).not.toContain(AMEND);
    });

    it("says it is waiting while the booking has not ended", () => {
      const { html } = pageFor(id, "USER", "PENDING", {}, true);
      expect(html).toContain(WAITING);
      expect(html).toContain(reason);
      expect(html).toContain(AMEND);
      expect(html).not.toContain(ENDED);
    });
  });

  it.each(["WAITLISTED", "WAITLIST_OFFERED"])("promises a member no payment once there is room on a %s booking, which needs an offer first (ALP-1283)", (status) => {
    const { html } = pageFor(OWNER_ID, "USER", "PENDING", { status });
    expect(html).toContain("Awaiting admin review.");
    expect(html).not.toContain("it can be paid only if the lodge has room");
  });

  const DECISIONS: [Decision, string][] = [
    ["APPROVED", "Approved by admin."],
    ["REJECTED", "Declined by admin."],
  ];

  describe.each(DECISIONS)("on a booking whose review was %s (ALP-1318)", (decision, told) => {
    it("shows a linked guest the decision, on a page without the review note", () => {
      const { html, data } = pageFor(GUEST_ID, "USER", decision);
      expect(html).toContain(told);
      expect(data).not.toContain(REVIEW_NOTE);
      expect(html).not.toContain(REVIEW_NOTE);
      expect(html).not.toContain("Admin note");
    });

    it.each(READS_EVERYTHING)("shows %s the decision and the review note", (_label, id, role) => {
      const { html } = pageFor(id, role, decision);
      expect(html).toContain(told);
      expect(html).toContain("Admin note:");
      expect(html).toContain(REVIEW_NOTE);
    });
  });
});

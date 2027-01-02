// @vitest-environment jsdom

import { render } from "@/lib/__tests__/support/club-time-render";
import { describe, expect, it } from "vitest";

import type { BookingDetailEditAccess } from "@/app/(authenticated)/bookings/[id]/_lib/booking-detail-edit-access";
import type { BookingDetailViewer } from "@/app/(authenticated)/bookings/[id]/_lib/booking-detail-viewer";
import { NO_ROOM_REVIEW_REASON } from "@/lib/review-reason-label";
import { BookingReviewNotices } from "@/app/(authenticated)/bookings/[id]/_components/booking-review-notices";

/**
 * #3500: the pending-review notice may only promise what the tree can do.
 *
 * A youth-only booking a member created is PARKED in `AWAITING_REVIEW`, which
 * every edit door refuses (`booking-edit-eligibility-one-home.test.ts`), so
 * "amend the booking to include an adult" is false there; a PAID booking
 * FLAGGED for review can be amended and clears in place
 * (`partial-stay-edit-pricing.test.ts`), but has already been paid, so
 * "payment cannot be taken" is false there. The component reads
 * `access.canModify` — the page's own edit answer — and the booking status, and
 * each sentence shows only where it is true.
 */

const AMEND = "You can amend the booking so that an adult stays every night a child does";
const NO_PAYMENT = "Payment cannot be taken until an admin approves";

function booking(overrides: Record<string, unknown>) {
  return {
    createdBy: null,
    requiresAdminReview: true,
    adminReviewStatus: "PENDING",
    adminReviewReason: "No adult guest on the booking",
    memberReviewJustification: null,
    adminReviewNotes: null,
    reviewAwaitsOfficer: true,
    paymentWaitsForReview: false,
    holdsBeds: true,
    changeRequests: [],
    ...overrides,
  } as never;
}

// The component takes the page's whole access object and its viewer since #3497
// added the owner-cancel notice; these cases turn only `canModify`, so the rest is
// built once with every flag off. A missing field is a compile error, which is what
// keeps this fixture honest when the real shape grows.
const baseAccess: BookingDetailEditAccess = {
  isDraft: false,
  isWaitlisted: false,
  isWaitlistOffered: false,
  isDeleted: false,
  canCancel: false,
  showArrivalTime: false,
  showRequestedRoom: false,
  bedAllocationLocked: false,
  showBedAllocationPanel: false,
  bookingCanHoldBeds: false,
  editPolicy: {
    canModify: false,
    mode: null,
    today: new Date("2026-07-01T00:00:00.000Z"),
    editableFrom: null,
    checkInEditable: false,
    reason: null,
  },
  canModify: false,
  canAdminOverride: false,
  canRequestFinishedStayPromoCorrection: false,
  canEditRequestedRoom: false,
  canEditNonMemberGuestNames: false,
  canFixNonMemberGuestNameTypos: false,
};

const accessWith = (canModify: boolean): BookingDetailEditAccess => ({
  ...baseAccess,
  canModify,
});

// Not the owner, so the #3497 owner-cancel notice never renders in these cases.
const viewer = { isBookingOwner: false } as BookingDetailViewer;

// `club` is only read for change-request dates, and every case renders none.
const club = {} as never;

describe("BookingReviewNotices pending-review copy (#3500)", () => {
  it("a parked booking is told payment waits on approval and that it cannot be changed — never to amend", () => {
    const { container } = render(
      <BookingReviewNotices
        booking={booking({ status: "AWAITING_REVIEW", paymentWaitsForReview: true })}
        club={club}
        viewer={viewer}
        access={accessWith(false)}
      />,
    );
    expect(container.textContent).toContain(NO_PAYMENT);
    expect(container.textContent).toContain("cannot be changed while it is under review");
    expect(container.textContent).not.toContain(AMEND);
  });

  it.each([
    ["Their aunt has the next room.", "Your reason:"],
    ["Automatic: when this booking was due to be confirmed, a child had no adult.", "Reason recorded:"],
  ])("heads %j with %j (ALP-1385)", (memberReviewJustification, label) => {
    const { container } = render(
      <BookingReviewNotices booking={booking({ status: "PENDING", memberReviewJustification })} club={club} viewer={viewer} access={accessWith(false)} />,
    );
    expect(container.textContent).toContain(label);
    expect(container.textContent?.includes("Your reason")).toBe(label === "Your reason:");
  });

  // ALP-1276: an earlier edit left these payable with the review still open.
  it("an old unpaid booking under review is told payment waits and that it can be amended", () => {
    const { container } = render(
      <BookingReviewNotices
        booking={booking({ status: "PAYMENT_PENDING", paymentWaitsForReview: true })}
        club={club}
        viewer={viewer}
        access={accessWith(true)}
      />,
    );
    expect(container.textContent).toContain(NO_PAYMENT);
    expect(container.textContent).toContain(AMEND);
    expect(container.textContent).not.toContain("cannot be changed while it is under review");
  });

  // ALP-1442: it owes nothing and no child is why, so neither paying nor adding an adult helps.
  it("a free booking there is no room for is told why, and never to pay or add an adult", () => {
    const row = booking({ status: "PAYMENT_PENDING", paymentWaitsForReview: true, holdsBeds: false, adminReviewReason: NO_ROOM_REVIEW_REASON });
    const { container } = render(<BookingReviewNotices booking={row} club={club} viewer={viewer} access={accessWith(true)} />);
    expect(container.textContent).toContain("no room for everyone on it");
    expect(container.textContent).toContain("No beds are held for this booking.");
    for (const untrue of [NO_PAYMENT, AMEND, "it can be paid"]) expect(container.textContent).not.toContain(untrue);
  });

  describe("a booking whose review found no room (ALP-1283)", () => {
    const NO_BEDS = "No beds are held for this booking. Once an admin approves it, it can be paid only if the lodge has room then.";
    const at = { instantDateTime: () => "4 Jul 2026, 9:00 am" } as never;
    const text = (row: Record<string, unknown>, viewerAuthorizationRole = "USER") =>
      render(
        <BookingReviewNotices
          booking={booking({ status: "DRAFT", paymentWaitsForReview: true, holdsBeds: false, draftExpiresAt: new Date("2026-07-03T21:00:00.000Z"), ...row })}
          club={at}
          viewer={{ ...viewer, viewerAuthorizationRole } as BookingDetailViewer}
          access={accessWith(true)}
        />,
      ).container.textContent;

    it("tells the member no beds are held, when it can be paid, and when the draft is removed", () => {
      expect(text({})).toContain(NO_BEDS);
      expect(text({})).toContain("This draft is removed after 4 Jul 2026, 9:00 am unless it has been paid by then, even if an admin has not decided.");
    });

    it.each([
      ["holds its beds", { status: "AWAITING_REVIEW", holdsBeds: true, draftExpiresAt: null }],
      ["has been decided", { reviewAwaitsOfficer: false, adminReviewStatus: "APPROVED" }],
    ])("says none of it once the booking %s", (_name, row) => {
      expect(text(row)).not.toContain("No beds are held");
      expect(text(row)).not.toContain("This draft is removed");
    });

    const NEEDS_ROOM = `${AMEND}, which clears this flag, once the lodge has room for the whole party, or on other dates.`;
    const ANY_TIME = `${AMEND} if you would like to clear this flag.`;
    it.each([
      ["a member's draft", {}, "USER", NEEDS_ROOM, ANY_TIME],
      ["an unpaid booking", { status: "PAYMENT_PENDING" }, "USER", NEEDS_ROOM, ANY_TIME],
      ["an unpaid booking, to an officer", { status: "PAYMENT_PENDING" }, "ADMIN", NEEDS_ROOM, ANY_TIME],
      // An officer's edit that adds an adult to one of these is not checked for beds.
      ["a draft, to an officer", {}, "ADMIN", ANY_TIME, NEEDS_ROOM],
      ["a waitlisted booking, to an officer", { status: "WAITLISTED", paymentWaitsForReview: false }, "ADMIN", ANY_TIME, NEEDS_ROOM],
      ["one that holds its beds", { status: "PAYMENT_PENDING", holdsBeds: true }, "USER", ANY_TIME, NEEDS_ROOM],
    ])("says when an adult can be added to %s", (_name, row, role, said, notSaid) => {
      expect(text(row, role)).toContain(said);
      expect(text(row, role)).not.toContain(notSaid);
    });

    it("names no removal time for a booking that is not a draft", () => {
      expect(text({ status: "PAYMENT_PENDING", draftExpiresAt: null })).toContain(NO_BEDS);
      expect(text({ status: "PAYMENT_PENDING", draftExpiresAt: null })).not.toContain("This draft is removed");
    });
  });

  it("a flagged PAID booking the viewer may edit is told to amend — never that payment cannot be taken", () => {
    const { container } = render(
      <BookingReviewNotices
        booking={booking({ status: "PAID" })}
        club={club}
        viewer={viewer}
        access={accessWith(true)}
      />,
    );
    expect(container.textContent).toContain(AMEND);
    expect(container.textContent).not.toContain(NO_PAYMENT);
  });

  it("a flagged PAID booking the viewer may NOT edit gets the heading only", () => {
    const { container } = render(
      <BookingReviewNotices
        booking={booking({ status: "PAID" })}
        club={club}
        viewer={viewer}
        access={accessWith(false)}
      />,
    );
    expect(container.textContent).toContain("Awaiting admin review.");
    expect(container.textContent).not.toContain(AMEND);
    expect(container.textContent).not.toContain(NO_PAYMENT);
  });

  it("an approved review shows neither sentence", () => {
    const { container } = render(
      <BookingReviewNotices
        booking={booking({ status: "PAID", adminReviewStatus: "APPROVED", reviewAwaitsOfficer: false })}
        club={club}
        viewer={viewer}
        access={accessWith(true)}
      />,
    );
    expect(container.textContent).toContain("Approved by admin.");
    expect(container.textContent).not.toContain(AMEND);
    expect(container.textContent).not.toContain(NO_PAYMENT);
  });
});

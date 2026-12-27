// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { render } from "@/lib/__tests__/support/club-time-render";
import { BookingLifecycleActions } from "../_components/booking-lifecycle-actions";
import { resolveBookingDetailViewer } from "../_lib/booking-detail-viewer";

/**
 * ALP-1201: the appeals already made on a cancelled booking stay readable once
 * nothing more can be refunded, and only the form for a new one goes. Drawn by
 * the page's own component with the real list, so what is read together is what
 * the member sees.
 */
const OWNER_ID = "owner-1";

type Appeal = { id: string; status: "PENDING" | "APPROVED" | "REJECTED"; reason: string; [field: string]: unknown };

const appeal = (id: string, status: Appeal["status"], fields: object = {}): Appeal => ({
  id,
  status,
  reason: `Reason of ${id}`,
  requestedAmountCents: null,
  approvedAmountCents: null,
  adminNotes: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  reviewedAt: null,
  ...fields,
});

const OLDER = appeal("older", "APPROVED", { approvedAmountCents: 10_000, refundedAmountCents: 10_000, adminNotes: "Snow closed the road, so we agreed." });
const NEWER = appeal("newer", "APPROVED", { approvedAmountCents: 30_000, refundedAmountCents: 0, bankOrCashOwedAmountCents: 30_000 });
const DECLINED = appeal("declined", "REJECTED", { adminNotes: "The policy was applied correctly." });
const PENDING = appeal("pending", "PENDING");

const NEW_APPEAL = { name: "Request Refund Appeal" };
const GROUP_REFUND_WAIT = /you can appeal once it has been made/;

/** The page's lifecycle section, with the appeals the page loaded also what the route answers. */
function draw({
  appeals = [],
  maxRefundableCents = 0,
  cardRefundOwedCents = 0,
  paymentStatus = "PARTIALLY_REFUNDED",
  organiserCardAppealPending = false,
  viewerId = OWNER_ID,
  role = "USER",
  bookingStatus = "CANCELLED",
  isDeleted = false,
}: {
  appeals?: Appeal[];
  maxRefundableCents?: number;
  cardRefundOwedCents?: number;
  paymentStatus?: string | null;
  organiserCardAppealPending?: boolean;
  viewerId?: string;
  role?: string;
  bookingStatus?: string;
  isDeleted?: boolean;
}) {
  const fetchMock = vi.fn(async () => ({ json: async () => appeals }));
  vi.stubGlobal("fetch", fetchMock);
  const booking = {
    id: "bk-1",
    memberId: OWNER_ID,
    member: { id: OWNER_ID, firstName: "Ada", lastName: "Owner" },
    organisationId: null,
    organisation: null,
    guests: [{ memberId: "guest-1", consentStatus: "ACCEPTED" }],
    status: bookingStatus,
    payment: paymentStatus ? { status: paymentStatus } : null,
    refundRequests: appeals.map(({ id, status }) => ({ id, status })),
  } as never;
  const viewer = resolveBookingDetailViewer({
    session: { user: { id: viewerId, role: role === "ADMIN" ? "ADMIN" : "MEMBER", accessRoles: [{ role }] } } as never,
    booking,
  });
  const { container } = render(
    <BookingLifecycleActions
      booking={booking}
      viewer={viewer}
      access={{ canCancel: false, isDeleted } as never}
      payment={{ maxRefundableCents, appealCardRefundOwedCents: cardRefundOwedCents } as never}
      messages={{} as never}
      canDeleteDraft={false}
      canSoftDeleteCancelled={false}
      backHref="/bookings"
      money={bindClubFormat(CLUB_FORMAT_TEST)}
      organiserCardAppealPending={organiserCardAppealPending}
    />,
  );
  return { container, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the appeals already made, once nothing more can be refunded", () => {
  it("still shows two approved appeals, the older one's note and what is still to be paid", async () => {
    draw({ appeals: [NEWER, OLDER] });

    expect(await screen.findByText("Reason of older")).toBeInTheDocument();
    expect(screen.getByText("Snow closed the road, so we agreed.")).toBeInTheDocument();
    expect(screen.getByText("Reason of newer")).toBeInTheDocument();
    expect(screen.getByText("$300.00 is still to be refunded by bank transfer or in cash.")).toBeInTheDocument();
    expect(screen.queryByRole("button", NEW_APPEAL)).not.toBeInTheDocument();
  });

  it("still shows a declined appeal and its note", async () => {
    draw({ appeals: [DECLINED] });

    expect(await screen.findByText("The policy was applied correctly.")).toBeInTheDocument();
    expect(screen.queryByRole("button", NEW_APPEAL)).not.toBeInTheDocument();
  });

  it("offers no new appeal on a fully refunded payment, whatever maximum the page works out", async () => {
    draw({ appeals: [OLDER], paymentStatus: "REFUNDED", maxRefundableCents: 5_000, cardRefundOwedCents: 2_500, organiserCardAppealPending: true });

    expect(await screen.findByText("Reason of older")).toBeInTheDocument();
    expect(screen.queryByRole("button", NEW_APPEAL)).not.toBeInTheDocument();
    expect(screen.queryByText(/nothing more to appeal for/)).not.toBeInTheDocument();
    expect(screen.queryByText(GROUP_REFUND_WAIT)).not.toBeInTheDocument();
  });

  it("shows the list with no payment row left to read", async () => {
    draw({ appeals: [OLDER], paymentStatus: null, maxRefundableCents: 5_000 });

    expect(await screen.findByText("Reason of older")).toBeInTheDocument();
    expect(screen.queryByRole("button", NEW_APPEAL)).not.toBeInTheDocument();
  });

  it("CONTROL: still offers a new appeal under the list while there is money left to refund", async () => {
    draw({ appeals: [DECLINED], maxRefundableCents: 5_000 });

    expect(await screen.findByRole("button", NEW_APPEAL)).toBeInTheDocument();
  });
});

describe("who and what sees no appeal list", () => {
  it("shows nothing for no appeals and nothing left to refund", () => {
    const { container, fetchMock } = draw({});

    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a guest on the booking", { viewerId: "guest-1" }],
    ["a Booking Officer", { viewerId: "officer-1", role: "ADMIN_BOOKINGS" }],
    ["a read-only admin", { viewerId: "readonly-1", role: "ADMIN_READONLY" }],
    ["a Full Admin on a deleted booking", { viewerId: "admin-1", role: "ADMIN", isDeleted: true }],
    ["the owner of a booking that is not cancelled", { bookingStatus: "PAID" }],
  ])("shows nothing and asks for nothing: %s", (_who, options) => {
    const { container, fetchMock } = draw({ appeals: [OLDER], maxRefundableCents: 5_000, cardRefundOwedCents: 2_500, organiserCardAppealPending: true, ...options });

    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("CONTROL: a Full Admin acting for the member reads the list", async () => {
    draw({ appeals: [OLDER], viewerId: "admin-1", role: "ADMIN" });

    expect(await screen.findByText("Reason of older")).toBeInTheDocument();
  });
});

describe("the notes read together with the list", () => {
  it("says only that the appeal waits, beside a pending appeal and a card refund still owed", async () => {
    draw({ appeals: [PENDING], cardRefundOwedCents: 2_500, organiserCardAppealPending: true });

    expect(await screen.findByText(/Your refund appeal is pending review/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing more to appeal for/)).not.toBeInTheDocument();
    expect(screen.queryByText(GROUP_REFUND_WAIT)).not.toBeInTheDocument();
  });

  it("gives a card refund's figure once when an appeal in the list already carries it", async () => {
    const waitingOnCard = appeal("on-card", "APPROVED", { approvedAmountCents: 2_500, refundedAmountCents: 0, cardPendingAmountCents: 2_500 });
    draw({ appeals: [waitingOnCard], cardRefundOwedCents: 2_500 });

    expect(await screen.findByText("There is nothing more to appeal for while the card refund above is outstanding.")).toBeInTheDocument();
    expect(screen.getAllByText(/\$25\.00/)).toHaveLength(1);
  });

  it.each([
    ["two appeals both waiting on their card refund", [1_000, 9_000]],
    ["one appeal beside another card refund on the payment", [6_000]],
  ])("gives the whole card refund as a total that counts what the list shows: %s", async (_case, amounts) => {
    const appeals = amounts.map((cents) =>
      appeal(`on-card-${cents}`, "APPROVED", { approvedAmountCents: cents, refundedAmountCents: 0, cardPendingAmountCents: cents }),
    );
    draw({ appeals, cardRefundOwedCents: 10_000 });

    expect(
      await screen.findByText("In all, $100.00 of card refund is still owed back to you, including what is shown above, so there is nothing more to appeal for while it is outstanding."),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/nothing more to appeal for/)).toHaveLength(1);
  });

  it("names a card refund no appeal in the list carries, and says it is a card refund", async () => {
    draw({ appeals: [NEWER], cardRefundOwedCents: 2_500 });

    expect(
      await screen.findByText("$25.00 of card refund is still owed back to you, so there is nothing more to appeal for while that refund is outstanding."),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/nothing more to appeal for/)).toHaveLength(1);
  });

  it("shows the group refund's wait once beside an appeal already decided", async () => {
    draw({ appeals: [DECLINED], organiserCardAppealPending: true });

    expect(await screen.findByText("Reason of declined")).toBeInTheDocument();
    expect(screen.getAllByText(GROUP_REFUND_WAIT)).toHaveLength(1);
  });
});

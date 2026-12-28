// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError } }));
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

/** An approved appeal with these figures, none of it refunded yet. */
const owing = (id: string, fields: object) => appeal(id, "APPROVED", { approvedAmountCents: 10_000, refundedAmountCents: 0, ...fields });

interface Drawn {
  appeals?: Appeal[];
  /** What the route answers, where it is not the appeals the page loaded. */
  answer?: () => Promise<unknown>;
  maxRefundableCents?: number;
  cardRefundOwedCents?: number;
  paymentStatus?: string | null;
  organiserCardAppealPending?: boolean;
  viewerId?: string;
  role?: string;
  bookingStatus?: string;
  isDeleted?: boolean;
}

/** The page's lifecycle section, with the appeals the page loaded also what the route answers. */
function section({
  appeals = [],
  answer = async () => appeals,
  maxRefundableCents = 0,
  cardRefundOwedCents = 0,
  paymentStatus = "PARTIALLY_REFUNDED",
  organiserCardAppealPending = false,
  viewerId = OWNER_ID,
  role = "USER",
  bookingStatus = "CANCELLED",
  isDeleted = false,
}: Drawn) {
  const fetchMock = vi.fn(async () => ({ json: answer }));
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
  const element = (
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
    />
  );
  return { element, fetchMock };
}

function draw(drawn: Drawn) {
  const { element, fetchMock } = section(drawn);
  const { container, rerender } = render(element);
  /** The page refreshed in place: its props are new, and the control stays mounted. */
  const refresh = (next: Drawn) => rerender(section(next).element);
  return { container, fetchMock, refresh };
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

  // With no appeal made, the page itself says a card refund is owed, and only where an appeal could be read.
  it.each([
    ["a booking that is not cancelled", { bookingStatus: "PAID" }],
    ["a deleted booking", { viewerId: "admin-1", role: "ADMIN", isDeleted: true }],
    ["a guest on the booking", { viewerId: "guest-1" }],
  ])("says nothing of a card refund owed, with no appeal made: %s", (_what, options) => {
    const { container } = draw({ cardRefundOwedCents: 2_500, ...options });

    expect(container).toBeEmptyDOMElement();
  });

  it("CONTROL: says it to the owner of a cancelled booking", () => {
    draw({ cardRefundOwedCents: 2_500 });

    expect(screen.getByText("$25.00 of card refund is still owed back to you, so there is nothing more to appeal for while that refund is outstanding.")).toBeInTheDocument();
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

  // One refund is never read as two, nor a figure given that the lines above cannot be added up to.
  const NOTES: Array<[string, Appeal[], number, string, string]> = [
    [
      "no card refund listed",
      [NEWER],
      2_500,
      "$25.00 of card refund is still owed back to you, so there is nothing more to appeal for while that refund is outstanding.",
      "$25.00 of card refund is still owed back to you, so it is not part of this maximum.",
    ],
    [
      "one appeal gives it all",
      [owing("on-card", { approvedAmountCents: 2_500, cardPendingAmountCents: 2_500 })],
      2_500,
      "There is nothing more to appeal for while the card refund above is outstanding.",
      "The card refund above is not part of this maximum.",
    ],
    [
      "two appeals give it all between them",
      [owing("a", { cardPendingAmountCents: 1_000 }), owing("b", { cardPendingAmountCents: 9_000 })],
      10_000,
      "There is nothing more to appeal for while the card refunds above are outstanding.",
      "The card refunds above are not part of this maximum.",
    ],
    [
      "the appeals give more than the figure, which a bank refund promised has capped",
      [owing("a", { cardPendingAmountCents: 2_000 }), owing("b", { cardPendingAmountCents: 5_000 })],
      6_000,
      "There is nothing more to appeal for while the card refunds above are outstanding.",
      "The card refunds above are not part of this maximum.",
    ],
    [
      "an appeal gives part of it, beside bank money",
      [owing("mixed", { approvedAmountCents: 32_000, cardPendingAmountCents: 2_000, bankOrCashOwedAmountCents: 30_000 })],
      5_000,
      "In all, $50.00 of card refund is still owed back to you, including any card refund shown above, so there is nothing more to appeal for while that refund is outstanding.",
      "In all, $50.00 of card refund is still owed back to you, including any card refund shown above, so it is not part of this maximum.",
    ],
    [
      "an old appeal lists a card refund no row tracks, which the figure leaves out",
      [owing("old", { approvedAmountCents: 2_500, cardUntrackedAmountCents: 2_500 })],
      4_000,
      "There is nothing more to appeal for while another card refund on this booking is still owed back to you.",
      "Another card refund on this booking is still owed back to you, so it is not part of this maximum.",
    ],
    [
      "that beside an appeal which gives it all",
      [owing("old", { cardUntrackedAmountCents: 2_500 }), owing("on-card", { cardPendingAmountCents: 4_000 })],
      4_000,
      "There is nothing more to appeal for while a card refund on this booking is still owed back to you.",
      "A card refund on this booking is still owed back to you, so it is not part of this maximum.",
    ],
    [
      "that beside an appeal which gives only part of it",
      [owing("old", { cardUntrackedAmountCents: 2_500 }), owing("on-card", { cardPendingAmountCents: 3_000 })],
      7_000,
      "There is nothing more to appeal for while another card refund on this booking is still owed back to you.",
      "Another card refund on this booking is still owed back to you, so it is not part of this maximum.",
    ],
  ];

  it.each(NOTES)("says why there is no new appeal: %s", async (_case, appeals, cardRefundOwedCents, atZero) => {
    draw({ appeals, cardRefundOwedCents });

    expect(await screen.findByText(atZero)).toBeInTheDocument();
    expect(screen.getAllByText(/nothing more to appeal for/)).toHaveLength(1);
  });

  it.each(NOTES)("says what the form's maximum leaves out: %s", async (_case, appeals, cardRefundOwedCents, _atZero, inForm) => {
    draw({ appeals, cardRefundOwedCents, maxRefundableCents: 7_500 });
    fireEvent.click(await screen.findByRole("button", NEW_APPEAL));

    expect(screen.getByText(inForm)).toBeInTheDocument();
    expect(screen.getAllByText(/part of this maximum/)).toHaveLength(1);
  });

  it("shows the group refund's wait once beside an appeal already decided", async () => {
    draw({ appeals: [DECLINED], organiserCardAppealPending: true });

    expect(await screen.findByText("Reason of declined")).toBeInTheDocument();
    expect(screen.getAllByText(GROUP_REFUND_WAIT)).toHaveLength(1);
  });
});

describe("the list does not load", () => {
  const FAILED = async () => Promise.reject(new TypeError("Failed to fetch"));
  const NOT_LOADED = "We could not load the refund appeals already made for this booking. Reload the page to see them.";

  it("still says how much card refund is owed", async () => {
    draw({ appeals: [OLDER], answer: FAILED, cardRefundOwedCents: 2_500 });

    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_LOADED);
    expect(screen.getByText("$25.00 of card refund is still owed back to you, so there is nothing more to appeal for while that refund is outstanding.")).toBeInTheDocument();
  });

  it("says the appeal waits instead, where the page knows of one", async () => {
    draw({ appeals: [PENDING], answer: FAILED, cardRefundOwedCents: 2_500, maxRefundableCents: 0 });

    expect(await screen.findByText(/Your refund appeal is pending review/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(NOT_LOADED);
    expect(screen.queryByText(/still owed back/)).not.toBeInTheDocument();
  });

  it("offers no second appeal beside one the page knows of", async () => {
    draw({ appeals: [PENDING], answer: FAILED, maxRefundableCents: 5_000 });

    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_LOADED);
    expect(screen.queryByRole("button", NEW_APPEAL)).not.toBeInTheDocument();
  });
});

describe("the page refreshes in place", () => {
  it("still says why a first appeal was refused when nothing is left to refund before the answer comes", async () => {
    const { container, fetchMock, refresh } = draw({ maxRefundableCents: 5_000 });
    fireEvent.click(await screen.findByRole("button", NEW_APPEAL));
    fireEvent.change(screen.getByLabelText("Reason for appeal"), { target: { value: "The road was closed." } });
    let refuse = (_reply: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (refuse = resolve)) as never);
    vi.stubGlobal("fetch", fetchMock);
    fireEvent.click(screen.getByRole("button", { name: "Submit Appeal" }));
    refresh({ maxRefundableCents: 0 });
    expect(container).toBeEmptyDOMElement();

    await act(async () => refuse(Response.json({ error: "There is nothing further to appeal for." }, { status: 400 })));

    expect(toastError).toHaveBeenCalledWith("There is nothing further to appeal for.");
  });

  const decided = (status: Appeal["status"]) => ({ ...PENDING, status, adminNotes: "Decided since." });

  it("reads the list again when an appeal is declined, which changes neither figure, and never empties it meanwhile", async () => {
    const { refresh } = draw({ appeals: [PENDING] });
    expect(await screen.findByText(/pending review/)).toBeInTheDocument();

    let answer = (_requests: Appeal[]) => {};
    refresh({ appeals: [decided("REJECTED")], answer: () => new Promise((resolve) => (answer = resolve)) });
    await act(async () => {});
    expect(screen.getByText("Reason of pending")).toBeInTheDocument();

    await act(async () => answer([decided("REJECTED")]));
    expect(screen.getByText("Decided since.")).toBeInTheDocument();
    expect(screen.queryByText(/pending review/)).not.toBeInTheDocument();
  });

  it("says a list that then fails to load was not loaded, rather than leave the old one up", async () => {
    const { refresh } = draw({ appeals: [PENDING] });
    expect(await screen.findByText(/pending review/)).toBeInTheDocument();

    refresh({ appeals: [decided("APPROVED")], answer: async () => ({ error: "Unavailable" }) });

    expect(await screen.findByRole("alert")).toHaveTextContent("We could not load the refund appeals");
    expect(screen.queryByText(/pending review/)).not.toBeInTheDocument();
  });
});

// @vitest-environment jsdom

/**
 * The booking page's delete, refund appeal and change request word a refusal for
 * whoever is reading it, the member or an officer acting for them, and the switch
 * to Internet Banking for the owner, who alone is offered it (#5347). The appeal
 * and the switch are about money, so a lost reply sends the reader to look before
 * asking twice. The price estimate beside the change request is a read, so a lost
 * one only says there is no price.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingEditor, type BookingEditorData } from "@/components/booking-editor";
import {
  ADMIN_CHANGE_ESTIMATE_FORBIDDEN,
  CHANGE_ESTIMATE_FAILED,
} from "@/components/booking-control-refusals";
import { DeleteBookingButton } from "@/components/delete-booking-button";
import { RefundAppealButton } from "@/components/refund-appeal-button";
import { SwitchToInternetBankingButton } from "@/components/switch-to-internet-banking-button";
import type { RefusalAudience } from "@/hooks/refused-write";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";
import { itWordsASharedWrite } from "@/lib/__tests__/support/shared-write-cases";
import {
  MEMBER_BOOKING_CHANGE_FORBIDDEN,
  MEMBER_CHANGE_ESTIMATE_FORBIDDEN,
  MEMBER_REQUEST_FORBIDDEN,
} from "@/lib/member-refusal-copy";
import {
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

const { push, refresh, toastSuccess } = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }), useSearchParams: () => null }));
vi.mock("sonner", () => ({ toast: { success: toastSuccess } }));

type Answer = () => Response | Promise<Response>;

const CHANGE_REQUESTS_URL = "/api/bookings/bk-1/change-requests";

/** `answer` is the write's own reply; what the page reads around it is answered as usual. */
function answerWith(write: string, answer: Answer, reads: Record<string, Answer> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (`${init?.method ?? "GET"} ${input}` === write) return answer();
      const read = Object.keys(reads).find((path) => input.endsWith(path));
      return read ? reads[read]() : Response.json({});
    }),
  );
}

const sentTo = (url: string) => vi.mocked(fetch).mock.calls.filter(([input, init]) => input === url && init?.method);

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function deleteDraft(audience: RefusalAudience, answer: Answer) {
  answerWith("DELETE /api/bookings/bk-1", answer);
  render(<DeleteBookingButton bookingId="bk-1" mode="draft" returnHref="/bookings" audience={audience} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Draft" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}

async function deleteCancelled(audience: RefusalAudience, answer: Answer) {
  answerWith("DELETE /api/bookings/bk-1", answer);
  render(<DeleteBookingButton bookingId="bk-1" mode="cancelled" returnHref="/bookings" audience={audience} />);
  fireEvent.change(screen.getByLabelText("Deletion reason"), { target: { value: "Entered twice" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete Cancelled Booking" }));
}

describe.each([
  ["a draft", deleteDraft, "this draft was deleted", "Delete Draft", /can no longer be found, it was deleted/],
  ["a cancelled booking", deleteCancelled, "this booking was deleted", "Delete Cancelled Booking", /A deleted booking says so at the top/],
] as const)("deleting %s", (_label, submit, outcome, button, howToCheck) => {
  itWordsASharedWrite({
    submit,
    outcome,
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    adminForbidden: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    expectUnsaved: () => {
      expect(sentTo("/api/bookings/bk-1")).toHaveLength(1);
      expect(push).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: button })).toBeEnabled();
    },
  });

  it("says how to tell whether a lost delete went through", async () => {
    await submit("member", () => htmlErrorPage(502));

    expect(await screen.findByText(howToCheck)).toBeInTheDocument();
  });

  it("keeps the busy 503, which says nothing was saved", async () => {
    await submit("member", () => Response.json({ error: TRANSACTION_CONTENDED_MESSAGE }, { status: 503 }));

    expect(await screen.findByText(TRANSACTION_CONTENDED_MESSAGE)).toBeInTheDocument();
  });

  it("lists what is in the way beside the route's sentence", async () => {
    await submit("admin", () =>
      Response.json(
        { error: "This booking has history to keep.", blockers: [{ code: "payment", label: "Payments", count: 2 }] },
        { status: 409 },
      ),
    );

    expect(await screen.findByText("This booking has history to keep.")).toBeInTheDocument();
    expect(screen.getByText("Payments (2)")).toBeInTheDocument();
  });

  it("goes back to the list once the server says it is deleted", async () => {
    await submit("member", () => Response.json({ success: true }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/bookings"));
    expect(refresh).toHaveBeenCalledOnce();
  });
});

const REASON = "The road was closed all weekend.";

async function appeal(audience: RefusalAudience, answer: Answer) {
  answerWith("POST /api/bookings/bk-1/refund-request", answer, { "/refund-request": () => Response.json([]) });
  render(<RefundAppealButton bookingId="bk-1" maxRefundableCents={7500} audience={audience} />);
  fireEvent.click(await screen.findByRole("button", { name: "Request Refund Appeal" }));
  fireEvent.change(screen.getByLabelText("Reason for appeal"), { target: { value: REASON } });
  fireEvent.click(screen.getByRole("button", { name: "Submit Appeal" }));
}

describe("appealing for a refund", () => {
  itWordsASharedWrite({
    submit: appeal,
    outcome: "the refund appeal was sent",
    memberForbidden: MEMBER_REQUEST_FORBIDDEN,
    adminForbidden: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    expectUnsaved: () => {
      expect(sentTo("/api/bookings/bk-1/refund-request")).toHaveLength(1);
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Reason for appeal")).toHaveValue(REASON);
      expect(screen.getByRole("button", { name: "Submit Appeal" })).toBeEnabled();
    },
  });

  it("sends the reader to look for a lost appeal before sending it again", async () => {
    await appeal("member", () => Promise.reject(new TypeError("Failed to fetch")));

    expect(await screen.findByText(/look for the appeal in this section before sending it again/)).toBeInTheDocument();
  });

  it("shows the appeal once the server has it", async () => {
    await appeal("member", () =>
      Response.json({ id: "rr-1", status: "PENDING", reason: REASON, createdAt: "2026-07-01T00:00:00.000Z" }, { status: 201 }),
    );

    expect(await screen.findByText(/Your refund appeal is pending review/)).toBeInTheDocument();
    expect(screen.getByText(REASON)).toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledOnce();
  });

  // The section is where a reader is told to look, so an unread list is not "none".
  it.each<[string, Answer]>([
    ["is refused", bareForbiddenReply],
    ["fails", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["is not JSON", () => htmlErrorPage(200)],
    ["is lost", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says the earlier appeals were not loaded when the list %s", async (_label, answer) => {
    answerWith("no write", bareForbiddenReply, { "/refund-request": answer });
    render(<RefundAppealButton bookingId="bk-1" maxRefundableCents={7500} audience="member" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We could not load the refund appeals already made for this booking. Reload the page before sending a new one.",
    );
  });

  it("says nothing about loading when there are simply no appeals", async () => {
    answerWith("no write", bareForbiddenReply, { "/refund-request": () => Response.json([]) });
    render(<RefundAppealButton bookingId="bk-1" maxRefundableCents={7500} audience="member" />);

    expect(await screen.findByRole("button", { name: "Request Refund Appeal" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

async function switchToInternetBanking(answer: Answer) {
  answerWith("POST /api/payments/switch-to-internet-banking", answer);
  render(<SwitchToInternetBankingButton bookingId="bk-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Pay by internet banking instead" }));
  fireEvent.click(await screen.findByRole("button", { name: "Switch to internet banking" }));
}

describe("switching to Internet Banking", () => {
  itWordsASharedWrite({
    submit: (_audience, answer) => switchToInternetBanking(answer),
    audiences: ["member"],
    outcome: "this booking was switched to internet banking",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(sentTo("/api/payments/switch-to-internet-banking")).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Pay by internet banking instead" })).toBeEnabled();
    },
  });

  it("says a lost switch may have gone through, before trying again or paying", async () => {
    await switchToInternetBanking(() => Promise.reject(new TypeError("Failed to fetch")));

    expect(
      await screen.findByText(/before trying again or paying, because the switch may already have gone through/),
    ).toBeInTheDocument();
  });

  it("keeps the busy 503, which asks for the status to be checked first", async () => {
    await switchToInternetBanking(() =>
      Response.json({ error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE }, { status: 503 }),
    );

    expect(await screen.findByText(TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE)).toBeInTheDocument();
  });
});

/** A stay under way, where a guest for a night already passed has to be asked for. */
const BOOKING = {
  id: "bk-1",
  lodgeName: "Lodge",
  checkIn: "2026-08-14",
  checkOut: "2026-08-18",
  nights: 4,
  status: "PAID",
  guests: [
    {
      id: "g1", firstName: "Mel", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: "m1",
      stayStart: null, stayEnd: null, nights: null, priceCents: 30000,
    },
  ],
  // What an owner who is also an officer carries too, so it cannot decide who is reading.
  viewerRole: "ADMIN",
  totalPriceCents: 30000,
  discountCents: 0,
  promoAdjustmentCents: 0,
  finalPriceCents: 30000,
  promo: null,
  hasNonMembers: false,
  nonMemberHoldUntil: null,
  canEditNonMemberGuestNames: false,
  canFixNonMemberGuestNameTypos: false,
  requiresAdminReview: false,
  adminReviewStatus: null,
  editPolicy: { mode: "in-progress", today: "2026-08-15", editableFrom: "2026-08-16", checkInEditable: false },
} as unknown as BookingEditorData;

/** The page in edit mode with a change only an admin can make, so the request card is showing. */
async function openRequestCard(audience: RefusalAudience | undefined, write: string, answer: Answer) {
  answerWith(write, answer, {
    "/api/members/family": () => Response.json({ familyMembers: [], partnerSharingCandidates: [] }),
    "/api/age-tier-settings": () => Response.json({ settings: [] }),
    "/modify-quote": () => Response.json({ error: "This booking is locked" }, { status: 400 }),
  });
  render(<BookingEditor booking={{ ...BOOKING, refusalAudience: audience }} canModify />);
  fireEvent.click(screen.getByRole("button", { name: "Edit Booking" }));
  fireEvent.change(screen.getByLabelText("Check-out"), { target: { value: "2026-08-19" } });
  await screen.findByText("This booking is locked");
}

async function requestChange(audience: RefusalAudience | undefined, answer: Answer) {
  await openRequestCard(audience, `POST ${CHANGE_REQUESTS_URL}`, answer);
  fireEvent.change(screen.getByLabelText(/Note for the booking officer/), { target: { value: "One more night" } });
  fireEvent.click(screen.getByRole("button", { name: "Request Admin Review" }));
}

describe("asking an admin for a change", () => {
  itWordsASharedWrite({
    submit: requestChange,
    outcome: "the request was sent",
    memberForbidden: MEMBER_REQUEST_FORBIDDEN,
    expectUnsaved: () => {
      expect(sentTo(CHANGE_REQUESTS_URL)).toHaveLength(1);
      expect(screen.queryByText("Request sent to admins")).not.toBeInTheDocument();
      expect(screen.getByLabelText(/Note for the booking officer/)).toHaveValue("One more night");
      expect(screen.getByRole("button", { name: "Request Admin Review" })).toBeEnabled();
    },
  });

  it("never mentions an admin role when the page did not say who is reading", async () => {
    await requestChange(undefined, bareForbiddenReply);

    expect(await screen.findByText(MEMBER_REQUEST_FORBIDDEN)).toBeInTheDocument();
  });

  it("says the request was sent once the server has it, and clears the note", async () => {
    await requestChange("member", () => Response.json({ id: "cr-1" }, { status: 201 }));

    expect(await screen.findByText("Request sent to admins")).toBeInTheDocument();
    expect(screen.getByLabelText(/Note for the booking officer/)).toHaveValue("");
  });
});

const ESTIMATE_URL = `${CHANGE_REQUESTS_URL}/quote`;

async function estimatePrice(audience: RefusalAudience | undefined, answer: Answer) {
  await openRequestCard(audience, `POST ${ESTIMATE_URL}`, answer);
  fireEvent.change(screen.getByLabelText("First name"), { target: { value: "Ari" } });
  fireEvent.change(screen.getByLabelText("Last name"), { target: { value: "Example" } });
  fireEvent.click(screen.getByRole("button", { name: "Add guest" }));
}

describe.each([
  ["admin", ADMIN_CHANGE_ESTIMATE_FORBIDDEN],
  ["member", MEMBER_CHANGE_ESTIMATE_FORBIDDEN],
] as const)("the price estimate beside the request, read by the %s", (audience, forbidden) => {
  it.each<[string, Answer, string]>([
    ["a worded 403", () => Response.json({ error: "Password change required" }, { status: 403 }), "Password change required"],
    ["a bare 403", bareForbiddenReply, forbidden],
    ["a worded 400", () => Response.json({ error: "Those nights are full" }, { status: 400 }), "Those nights are full"],
    ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }), CHANGE_ESTIMATE_FAILED],
    ["a 200 that is not JSON", () => htmlErrorPage(200), CHANGE_ESTIMATE_FAILED],
    ["a 200 with no estimate in it", () => Response.json({}), CHANGE_ESTIMATE_FAILED],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), CHANGE_ESTIMATE_FAILED],
  ])("words %s", async (_label, answer, sentence) => {
    await estimatePrice(audience, answer);

    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(sentTo(ESTIMATE_URL)).toHaveLength(1);
    // A price that cannot be shown does not stop the request.
    expect(screen.getByRole("button", { name: "Request Admin Review" })).toBeEnabled();
    if (audience === "member") expect(screen.queryByText(/admin role/i)).not.toBeInTheDocument();
  });
});

it("never mentions an admin role in a refused estimate when the page did not say who is reading", async () => {
  await estimatePrice(undefined, bareForbiddenReply);

  expect(await screen.findByText(MEMBER_CHANGE_ESTIMATE_FORBIDDEN)).toBeInTheDocument();
});

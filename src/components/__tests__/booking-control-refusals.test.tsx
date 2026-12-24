// @vitest-environment jsdom

/**
 * The booking page's controls that a member and an officer acting for them both
 * use word a refusal for whichever of the two is reading (#5347). Cancelling
 * can move money before its reply is lost, so an unanswered cancel is never
 * called failed.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArrivalTimeEditor } from "@/components/arrival-time-editor";
import { ADMIN_CANCEL_PREVIEW_FORBIDDEN, CANCEL_PREVIEW_FAILED } from "@/components/booking-control-refusals";
import { BookingNotesEditor } from "@/components/booking-notes-editor";
import { CancelBookingButton } from "@/components/cancel-booking-button";
import { ConfirmDraftButton } from "@/components/confirm-draft-button";
import type { RefusalAudience } from "@/hooks/refused-write";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";
import { itWordsASharedWrite } from "@/lib/__tests__/support/shared-write-cases";
import { MEMBER_BOOKING_CHANGE_FORBIDDEN, MEMBER_CANCEL_PREVIEW_FORBIDDEN } from "@/lib/member-refusal-copy";
import {
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

type Answer = () => Response | Promise<Response>;

const PREVIEW = {
  refundAmountCents: 4500,
  keptAmountCents: 500,
  changeFeeCents: 0,
  refundPercentage: 90,
  creditRefundAmountCents: 5000,
  creditRefundPercentage: 100,
  creditRestoredCents: 0,
  totalPaidCents: 5000,
  hasPayment: true,
};

function answerWith(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.endsWith("/cancel-preview") ? Response.json(PREVIEW) : answer())),
  );
}

const lastRequest = () => vi.mocked(fetch).mock.lastCall;

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("saving the notes", () => {
  itWordsASharedWrite({
    submit: async (audience, answer) => {
      answerWith(answer);
      render(<BookingNotesEditor bookingId="bk-1" initialNotes="" canEdit audience={audience} />);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Two of us are vegetarian." } });
      fireEvent.click(screen.getByRole("button", { name: "Save Notes" }));
    },
    outcome: "the notes were saved",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/bookings/bk-1/notes", expect.objectContaining({ method: "PUT" })]);
      expect(screen.queryByText("Saved")).not.toBeInTheDocument();
      expect(screen.getByRole("textbox")).toHaveValue("Two of us are vegetarian.");
      expect(screen.getByRole("button", { name: "Save Notes" })).toBeEnabled();
    },
  });

  it("says Saved once the server says so", async () => {
    answerWith(() => Response.json({ id: "bk-1", notes: "Late" }));
    render(<BookingNotesEditor bookingId="bk-1" initialNotes="" canEdit audience="member" />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Late" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Notes" }));

    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });
});

describe.each([
  ["saving", "17:30", "PUT"],
  ["clearing", "", "DELETE"],
])("%s the arrival time", (_label, staged, method) => {
  itWordsASharedWrite({
    submit: async (audience, answer) => {
      answerWith(answer);
      render(<ArrivalTimeEditor bookingId="bk-1" initialTime="09:30" canEdit audience={audience} />);
      fireEvent.change(screen.getByLabelText("Expected arrival time"), { target: { value: staged } });
      fireEvent.click(screen.getByRole("button", { name: "Save arrival time" }));
    },
    outcome: "your change to the arrival time was saved",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/bookings/bk-1/arrival-time", expect.objectContaining({ method })]);
      expect(screen.queryByText("Saved")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Expected arrival time")).toHaveValue(staged);
      expect(screen.getByRole("button", { name: "Save arrival time" })).toBeEnabled();
    },
  });
});

const CANCEL_LABEL = { admin: "Cancel on behalf of member", member: "Cancel Booking" };

const renderCancel = (audience: RefusalAudience) => {
  render(<CancelBookingButton bookingId="bk-1" onBehalfOfMember={audience === "admin"} />);
  fireEvent.click(screen.getByRole("button", { name: CANCEL_LABEL[audience] }));
};

async function cancel(audience: RefusalAudience, answer: Answer) {
  answerWith(answer);
  renderCancel(audience);
  fireEvent.click(await screen.findByRole("button", { name: "Confirm Cancellation" }));
}

describe("cancelling the booking", () => {
  itWordsASharedWrite({
    submit: cancel,
    outcome: "the booking was cancelled",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/bookings/bk-1/cancel", expect.objectContaining({ method: "POST" })]);
      expect(refresh).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
    },
  });

  it("says a lost cancel may already have gone through, with its refund", async () => {
    await cancel("member", () => htmlErrorPage(502));

    expect(await screen.findByText(/cancellation and any refund may already have gone through/)).toBeInTheDocument();
  });

  it("keeps the busy 503, which asks for the status to be checked first", async () => {
    await cancel("member", () => Response.json({ error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE }, { status: 503 }));

    expect(await screen.findByText(TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE)).toBeInTheDocument();
  });
});

describe.each<[RefusalAudience, string]>([
  ["admin", ADMIN_CANCEL_PREVIEW_FORBIDDEN],
  ["member", MEMBER_CANCEL_PREVIEW_FORBIDDEN],
])("loading what a cancellation refunds, read by the %s", (audience, forbidden) => {
  it.each<[string, Answer, string]>([
    ["a worded 403", () => Response.json({ error: "Password change required" }, { status: 403 }), "Password change required"],
    ["a bare 403", bareForbiddenReply, forbidden],
    ["a worded 400", () => Response.json({ error: "This booking is already cancelled." }, { status: 400 }), "This booking is already cancelled."],
    ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }), CANCEL_PREVIEW_FAILED],
    ["a 200 that is not JSON", () => htmlErrorPage(200), CANCEL_PREVIEW_FAILED],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), CANCEL_PREVIEW_FAILED],
  ])("says why for %s and offers nothing to confirm", async (_label, answer, sentence) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    renderCancel(audience);

    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm Cancellation" })).not.toBeInTheDocument();
    if (audience === "member") expect(screen.queryByText(/admin role/i)).not.toBeInTheDocument();
  });
});

async function confirmDraft(audience: RefusalAudience, answer: Answer) {
  answerWith(answer);
  render(<ConfirmDraftButton bookingId="bk-1" audience={audience} />);
  fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }));
}

describe("confirming a draft", () => {
  itWordsASharedWrite({
    submit: confirmDraft,
    outcome: "this draft was confirmed",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    // Bookings edit does not reach this route, so the shared reason would mislead.
    adminForbidden: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    expectUnsaved: () => {
      expect(lastRequest()).toEqual(["/api/bookings/bk-1/confirm-draft", { method: "POST" }]);
      expect(refresh).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeEnabled();
    },
  });

  it.each<RefusalAudience>(["admin", "member"])("keeps the busy 503 for the %s, which says nothing was saved", async (audience) => {
    await confirmDraft(audience, () => Response.json({ error: TRANSACTION_CONTENDED_MESSAGE }, { status: 503 }));

    expect(await screen.findByText(TRANSACTION_CONTENDED_MESSAGE)).toBeInTheDocument();
  });

  it.each<RefusalAudience>(["admin", "member"])("tells the %s the lodge is full, not that the outcome is unknown", async (audience) => {
    const sentence = "Not enough beds available for your dates.";
    await confirmDraft(audience, () => Response.json({ error: sentence }, { status: 409 }));

    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText(/could not (confirm|verify) whether/)).not.toBeInTheDocument();
  });

  it("reloads the page once the server says it is confirmed", async () => {
    await confirmDraft("member", () => Response.json({ success: true }));

    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  });
});

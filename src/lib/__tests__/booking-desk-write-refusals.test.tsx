// @vitest-environment jsdom

/**
 * #5347 step 12c: the booking desk writes that email a member or move money (the
 * fresh email copies, the No emails switch, the manual payment, and the resend and
 * withdraw payment request buttons) read a refused, unanswered or unreadable reply
 * the one shared way. A worded 403 keeps its sentence, a bare 403 shows the
 * shared reason, a 4xx shows the route's sentence, and the routes' own worded
 * replies are kept where the route documents them. A server fault that may follow
 * the send or the commit, a dropped connection and a success that cannot be read
 * all say the outcome could not be confirmed, never "failed" and never the
 * browser's "Failed to fetch".
 *
 * MUTATION PROOF. Put `data.error || "<fallback>"` (or the old `err.message`)
 * back in a component, or take `contended` or a `worded` status out of its
 * `writeOutcomeSentence` call, and the cases for that site fail.
 */
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError, warning: mocks.toastWarning },
}));
vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true), confirmDialog: null }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { BookingFreshEmailCopiesPanel } from "@/components/admin/booking-fresh-email-copies-panel";
import { BookingManualPaymentControls } from "@/components/admin/booking-manual-payment-controls";
import { BookingNoEmailsControls } from "@/components/admin/booking-no-emails-controls";
import { ResendAdditionalPaymentButton } from "@/components/admin/resend-additional-payment-button";
import { WithdrawAdditionalPaymentButton } from "@/components/admin/withdraw-additional-payment-button";
import {
  FRESH_COPY_FAILED,
  FRESH_COPY_SERVER_UNCONFIRMED,
  FRESH_COPY_UNCONFIRMED,
  manualPaymentFailed,
  manualPaymentUnconfirmed,
  NO_EMAILS_FAILED,
  NO_EMAILS_SERVER_UNCONFIRMED,
  NO_EMAILS_UNCONFIRMED,
  RESEND_FAILED,
  RESEND_SERVER_UNCONFIRMED,
  RESEND_UNCONFIRMED,
  WITHDRAW_FAILED,
  WITHDRAW_SERVER_UNCONFIRMED,
  WITHDRAW_UNCONFIRMED,
} from "@/components/admin/booking-desk-refusals";
import { writeOutcomeSentence } from "@/hooks/refused-write";
import { contendedRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (status: number, body: unknown) => Response.json(body, { status });
const dropped = () => {
  throw new TypeError("Failed to fetch");
};
const unreadable = () => new Response("<html>Gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } });
const stubFetch = (answer: () => Response) => vi.stubGlobal("fetch", vi.fn(async () => answer()));

// The routes' own worded 5xx, as their sources send them: pinned against the
// route files below, so a reworded route fails here rather than drifting.
const readRoute = (path: string) => readFileSync(path, "utf8");
const NOT_SENT =
  "Nothing was sent, and this email is never retried automatically because it carries a door code or payment link. Fix the cause, then send a fresh copy again.";
const CARD_NOT_CANCELLED =
  "The card provider did not confirm the cancellation (a payment may be in progress). What the member owes was not changed - try again shortly.";
const RESEND_NOT_SENT = "We could not send the payment request email. Please try again.";
const RESEND_UNREADABLE_SWITCH = "We could not check this booking's email settings, so nothing was sent. Please try again.";

describe("the routes' worded replies are the ones these screens keep", () => {
  it("fresh email copy: its 502 and 503 say nothing was sent", () => {
    const lib = readRoute("src/lib/booking-fresh-email-copy.ts");
    expect(lib).toContain(NOT_SENT);
    expect(lib).toContain("status: 503");
    expect(lib).toContain("status: 502");
    // The route's catch-all 500 claims the copy "could not be sent", which may follow a send.
    expect(readRoute("src/app/api/admin/bookings/[id]/fresh-email-copy/route.ts")).toContain("{ status: 500 }");
  });

  it("additional payment resend: its 502 and 503 are worded for the officer", () => {
    const lib = readRoute("src/lib/additional-payment-resend-service.ts");
    expect(lib).toContain(RESEND_NOT_SENT);
    expect(lib).toContain(RESEND_UNREADABLE_SWITCH);
    // The audit row is written after the email goes, so the route's 500 may follow a send.
    expect(lib.indexOf("await createAuditLog")).toBeGreaterThan(lib.indexOf("sendAdditionalPaymentReminderEmail({"));
  });

  it("withdraw: its 502 says what the member owes was not changed and its busy 503 says to check first", () => {
    const route = readRoute("src/app/api/admin/bookings/[id]/additional-payment/withdraw/route.ts");
    expect(route).toContain("TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE");
    expect(readRoute("src/lib/additional-payment-withdraw.ts")).toContain(CARD_NOT_CANCELLED);
  });

  it("manual payment sends the busy 503 and revalidates pages after its commit", () => {
    const route = readRoute("src/app/api/admin/bookings/[id]/mark-paid/route.ts");
    expect(route).toContain("transactionContendedResponse(");
    expect(route.indexOf("revalidateAdminPage(")).toBeGreaterThan(route.indexOf("applyManualBookingPayment("));
  });
});

describe("writeOutcomeSentence", () => {
  const write = { failed: "failed", unconfirmed: "unconfirmed" };
  it("keeps a worded status only where the screen lists it", () => {
    const body = { error: "Nothing was sent." };
    expect(writeOutcomeSentence(502, body, { ...write, worded: [502] })).toBe("Nothing was sent.");
    expect(writeOutcomeSentence(502, body, write)).toBe("unconfirmed");
    expect(writeOutcomeSentence(502, "<html>", { ...write, worded: [502] })).toBe("unconfirmed");
  });

  it("keeps the busy 503 only for a route that sends it", () => {
    const body = { error: TRANSACTION_CONTENDED_MESSAGE };
    expect(writeOutcomeSentence(503, body, { ...write, contended: true })).toBe(TRANSACTION_CONTENDED_MESSAGE);
    expect(writeOutcomeSentence(503, body, write)).toBe("unconfirmed");
  });

});

describe("fresh email copies", () => {
  const says = (text: string) => waitFor(() => expect(document.body).toHaveTextContent(text));
  const send = async () => {
    render(
      <BookingFreshEmailCopiesPanel
        bookingId="bk-1"
        options={[{ template: "booking-confirmed", unavailableReason: null, unarchivedFailureCount: 0 }]}
        canEdit
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send fresh confirmation" }));
  };

  it.each(refusalCases(FRESH_COPY_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    stubFetch(answer);
    await send();
    await says(expected);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each([
    ["502, the mail transport failed", 502],
    ["503, a setting could not be read", 503],
  ])("keeps the route's own %s sentence: nothing was sent", async (_name, status) => {
    stubFetch(() => reply(status, { error: NOT_SENT }));
    await send();
    await says(NOT_SENT);
  });

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    stubFetch(dropped);
    await send();
    await says(FRESH_COPY_UNCONFIRMED);
    expect(document.body).not.toHaveTextContent(/Failed to fetch|could not be sent/);
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    stubFetch(unreadable);
    await send();
    await says(FRESH_COPY_UNCONFIRMED);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("tells the officer what they can do: ask the owner, and reload to see whether the copy is listed as failed", async () => {
    stubFetch(dropped);
    await send();
    await says("The owner may already have it, so ask them first. Reload the page to see whether this copy is listed as failed.");
    expect(document.body).not.toHaveTextContent("delivery log");
  });

  it("gives a 4xx with no sentence the screen's own message", async () => {
    stubFetch(() => reply(409, {}));
    await send();
    await says(FRESH_COPY_FAILED);
  });
});

describe("the No emails switch", () => {
  const press = async () => {
    render(
      <BookingNoEmailsControls
        bookingId="bk-1"
        noEmails={false}
        noEmailsAt={null}
        setByName={null}
        hasLiveWaitlistOffer={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Turn off all emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes — I will tell the member myself" }));
  };

  it.each(refusalCases(NO_EMAILS_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    stubFetch(answer);
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(mocks.toastError).toHaveBeenCalledWith(expected);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("says the route's own 500 could not be confirmed: a connection lost at commit reaches it too", async () => {
    stubFetch(() => reply(500, { error: NO_EMAILS_FAILED }));
    await press();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(NO_EMAILS_SERVER_UNCONFIRMED);
    expect(alert).not.toHaveTextContent(NO_EMAILS_FAILED);
  });

  it("gives a 4xx with no sentence the screen's own message", async () => {
    stubFetch(() => reply(422, {}));
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(NO_EMAILS_FAILED);
  });

  it("says a dropped connection could not be confirmed, with the dialog still open", async () => {
    stubFetch(dropped);
    await press();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(NO_EMAILS_UNCONFIRMED);
    expect(alert).not.toHaveTextContent(/Failed to update|Failed to fetch/);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    stubFetch(unreadable);
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(NO_EMAILS_UNCONFIRMED);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("manual payment", () => {
  const state = {
    amountOwingCents: 12000,
    storedCreditElectionCents: null,
    outstandingAdditionalCents: 0,
    canMarkPaid: true,
    markPaidBlockedReason: null,
    manuallyMarkedPaidAt: null,
    manuallyMarkedPaidByName: null,
    manualPaymentNote: null,
    canReverse: false,
    reverseBlockedReason: null,
  };
  const record = () => {
    render(<BookingManualPaymentControls bookingId="bk_1" memberName="Ada Lovelace" state={state} />);
    fireEvent.click(screen.getByRole("button", { name: /Record manual payment/i }));
    fireEvent.click(screen.getByRole("button", { name: "Record and email member" }));
  };
  const reverse = () => {
    render(
      <BookingManualPaymentControls
        bookingId="bk_1"
        memberName="Ada Lovelace"
        state={{
          ...state,
          canMarkPaid: false,
          canReverse: true,
          manuallyMarkedPaidAt: "2026-07-20T00:00:00Z",
          manuallyMarkedPaidByName: "Ada Lovelace",
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reverse manual payment" }));
    fireEvent.click(screen.getByRole("button", { name: "Reverse payment" }));
  };

  const PAID_SERVER_FAULT = manualPaymentUnconfirmed("paid", true);
  // The recovery alert is always mounted, empty until it has something to say.
  const alertSays = (text: string) =>
    waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text));

  it.each(refusalCases(PAID_SERVER_FAULT).filter(([name]) => !name.includes("5xx") && !name.includes("502")))(
    "%s",
    async (_name, answer, expected) => {
      stubFetch(answer);
      record();
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expected));
      expect(screen.getByRole("alert")).toBeEmptyDOMElement();
    },
  );

  it("keeps the route's busy 503 as a refusal, with the recording buttons still armed", async () => {
    stubFetch(() => reply(503, { error: TRANSACTION_CONTENDED_MESSAGE, code: TRANSACTION_CONTENDED_CODE }));
    record();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(TRANSACTION_CONTENDED_MESSAGE));
    expect(screen.getByRole("button", { name: "Record and email member" })).toBeEnabled();
  });

  it.each([
    ["a server fault", () => reply(500, { error: "Manual booking payment failed." })],
    ["an unreadable gateway page", () => new Response("<html>Bad gateway</html>", { status: 502 })],
    ["an unreadable 503", () => new Response("<html>Unavailable</html>", { status: 503 })],
  ])("holds %s as unconfirmed in the dialog, never 'could not record'", async (_name, answer) => {
    stubFetch(answer);
    record();
    await alertSays(PAID_SERVER_FAULT);
    expect(screen.getByRole("alert")).not.toHaveTextContent(manualPaymentFailed("paid"));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Record and email member" })).toBeDisabled();
  });

  it("holds a success whose reply cannot be read as unconfirmed, never 'Done.'", async () => {
    stubFetch(unreadable);
    record();
    await alertSays(manualPaymentUnconfirmed("paid", false));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("words a 4xx with no sentence by direction: a reversal is not 'could not record'", async () => {
    stubFetch(() => reply(409, {}));
    reverse();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(manualPaymentFailed("unpaid")));
    expect(manualPaymentFailed("unpaid")).toBe("Could not reverse this manual payment.");
    cleanup();
    vi.clearAllMocks();
    stubFetch(() => reply(409, {}));
    record();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(manualPaymentFailed("paid")));
    expect(manualPaymentFailed("paid")).toBe("Could not record this payment.");
  });

  it("names the reversal, not a recording, when a reversal cannot be confirmed", async () => {
    stubFetch(dropped);
    reverse();
    await alertSays(manualPaymentUnconfirmed("unpaid", false));
    cleanup();
    stubFetch(() => reply(500, {}));
    reverse();
    await alertSays(manualPaymentUnconfirmed("unpaid", true));
    expect(manualPaymentUnconfirmed("unpaid", true)).not.toContain("recorded");
  });

  it("shows the route's message on success", async () => {
    stubFetch(() => reply(200, { success: true, message: "Payment recorded. The member was not emailed." }));
    record();
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Payment recorded. The member was not emailed."));
  });
});

describe("resend payment request", () => {
  const press = () => {
    render(<ResendAdditionalPaymentButton bookingId="bk-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Resend payment request email" }));
  };

  it.each(refusalCases(RESEND_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    stubFetch(answer);
    press();
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });

  it.each([
    ["502, the mail transport failed", 502, RESEND_NOT_SENT],
    ["503, the No emails switch could not be read", 503, RESEND_UNREADABLE_SWITCH],
  ])("keeps the route's own %s sentence", async (_name, status, sentence) => {
    stubFetch(() => reply(status, { error: sentence }));
    press();
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it("says a dropped connection could not be confirmed, never 'Failed to fetch'", async () => {
    stubFetch(dropped);
    press();
    expect(await screen.findByText(RESEND_UNCONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    stubFetch(unreadable);
    press();
    expect(await screen.findByText(RESEND_UNCONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText("Payment request emailed to the member.")).not.toBeInTheDocument();
  });

  it("gives a 4xx with no sentence the screen's own message", async () => {
    stubFetch(() => reply(409, {}));
    press();
    expect(await screen.findByText(RESEND_FAILED)).toBeInTheDocument();
  });
});

describe("withdraw payment request", () => {
  const press = () => {
    render(<WithdrawAdditionalPaymentButton bookingId="bk-1" amountCents={4500} />);
    fireEvent.click(screen.getByRole("button", { name: "Withdraw payment request" }));
    fireEvent.click(screen.getByRole("button", { name: "Withdraw $45.00" }));
  };

  it.each(contendedRefusalCases(WITHDRAW_SERVER_UNCONFIRMED).filter(([name]) => !name.includes("busy 503")))(
    "%s",
    async (_name, answer, expected) => {
      stubFetch(answer);
      press();
      expect(await screen.findByText(expected)).toBeInTheDocument();
    },
  );

  it("keeps the route's busy 503, which tells the officer to check the status first", async () => {
    stubFetch(() =>
      reply(503, { error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE, code: TRANSACTION_CONTENDED_CODE }),
    );
    press();
    expect(await screen.findByText(TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE)).toBeInTheDocument();
  });

  it("keeps the route's 502, which says the provider did not confirm the cancellation and what the member owes was not changed", async () => {
    stubFetch(() => reply(502, { error: CARD_NOT_CANCELLED }));
    press();
    expect(await screen.findByText(CARD_NOT_CANCELLED)).toBeInTheDocument();
  });

  it("says a dropped connection could not be confirmed and not to press again, never 'Failed to fetch'", async () => {
    stubFetch(dropped);
    press();
    const sentence = await screen.findByText(WITHDRAW_UNCONFIRMED);
    expect(sentence).toHaveTextContent("Do not press Withdraw again yet");
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    stubFetch(unreadable);
    press();
    expect(await screen.findByText(WITHDRAW_UNCONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText(/The member no longer owes it/)).not.toBeInTheDocument();
  });

  it("gives a 4xx with no sentence the screen's own message", async () => {
    stubFetch(() => reply(409, {}));
    press();
    expect(await screen.findByText(WITHDRAW_FAILED)).toBeInTheDocument();
  });
});

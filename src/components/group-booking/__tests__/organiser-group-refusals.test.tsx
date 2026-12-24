// @vitest-environment jsdom

/**
 * The organiser's group card says what a refused or lost request means (#5347).
 * Only the booking's owner sees it, so it is only ever worded for a member.
 * Settling opens a card payment or raises an invoice, and is asked again after a
 * card payment, so a lost reply never reads as nothing paid.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/stripe/StripeProvider", () => ({ default: () => <div>Card form</div> }));
vi.mock("@/components/stripe/PaymentForm", () => ({ default: () => null }));

import { OrganiserGroupBookingCard, type OrganiserGroupState } from "@/components/group-booking/organiser-group-booking-card";
import type { RefusalAudience } from "@/hooks/refused-write";
import { itWordsASharedWrite } from "@/lib/__tests__/support/shared-write-cases";
import { MEMBER_BOOKING_CHANGE_FORBIDDEN, MEMBER_GROUP_SETTLE_FORBIDDEN } from "@/lib/member-refusal-copy";
import {
  TRANSACTION_CONTENDED_MESSAGE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

type Answer = () => Response | Promise<Response>;

const GROUP: OrganiserGroupState = {
  code: "ABCD2345",
  status: "OPEN",
  paymentMode: "ORGANISER_PAYS",
  joinDeadline: null,
  maxJoiners: null,
  joiners: [
    {
      id: "j1",
      name: "Jo Member",
      guestCount: 1,
      status: "CONFIRMED",
      priceCents: 4500,
      moneyReconciliation: { visibility: "WITHHELD" },
      isMember: true,
      paysOwn: false,
    },
  ],
  settlement: null,
};

function press(button: string, group: OrganiserGroupState | null, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => (init?.method ? answer() : Response.json({}))),
  );
  render(<OrganiserGroupBookingCard bookingId="bk-1" canOpenGroup group={group} />);
  fireEvent.click(screen.getByRole("button", { name: button }));
}

const sent = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init?.method} ${url}`);
const MEMBER_ONLY: RefusalAudience[] = ["member"];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const openGroup = (answer: Answer) => press("Open group booking", null, answer);
const closeGroup = (answer: Answer) => press("Close to new joins", GROUP, answer);
const settle = (answer: Answer) => press("Settle group total", GROUP, answer);

describe("opening the group", () => {
  itWordsASharedWrite({
    submit: async (_audience, answer) => openGroup(answer),
    audiences: MEMBER_ONLY,
    outcome: "the group was opened",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(sent()).toEqual(["POST /api/group-bookings"]);
      expect(screen.getByRole("button", { name: "Open group booking" })).toBeEnabled();
    },
  });

  it("shows the join code once the server has opened it", async () => {
    openGroup(() =>
      Response.json({ joinCode: "WXYZ6789", status: "OPEN", paymentMode: "EACH_PAYS_OWN", joinDeadline: null, maxJoiners: null }, { status: 201 }),
    );

    expect(await screen.findByText("WXYZ6789")).toBeInTheDocument();
  });
});

describe("closing the group to new joins", () => {
  itWordsASharedWrite({
    submit: async (_audience, answer) => closeGroup(answer),
    audiences: MEMBER_ONLY,
    outcome: "your change to the group was saved",
    memberForbidden: MEMBER_BOOKING_CHANGE_FORBIDDEN,
    expectUnsaved: () => {
      expect(sent()).toEqual(["PATCH /api/group-bookings/ABCD2345"]);
      expect(screen.getByRole("button", { name: "Close to new joins" })).toBeEnabled();
    },
  });

  it("keeps the busy 503, which says nothing was saved", async () => {
    closeGroup(() => Response.json({ error: TRANSACTION_CONTENDED_MESSAGE }, { status: 503 }));

    expect(await screen.findByText(TRANSACTION_CONTENDED_MESSAGE)).toBeInTheDocument();
  });

  it("offers to reopen once the server has closed it", async () => {
    closeGroup(() => Response.json({ status: "CLOSED" }));

    expect(await screen.findByRole("button", { name: "Reopen to new joins" })).toBeInTheDocument();
  });
});

describe("settling the group's bill", () => {
  itWordsASharedWrite({
    submit: async (_audience, answer) => settle(answer),
    audiences: MEMBER_ONLY,
    outcome: "your request to settle the group went through",
    memberForbidden: MEMBER_GROUP_SETTLE_FORBIDDEN,
    expectUnsaved: () => {
      expect(sent()).toEqual(["POST /api/group-bookings/ABCD2345/settle"]);
      expect(screen.queryByText("Card form")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Settle group total" })).toBeEnabled();
    },
  });

  it("sends the organiser to check the bill after a lost reply, before trying again or paying", async () => {
    settle(() => Promise.reject(new TypeError("Failed to fetch")));

    expect(
      await screen.findByText(/before trying again or paying, because an invoice or a payment may already be under way\. A card payment may not show there yet/),
    ).toBeInTheDocument();
  });

  it("keeps the busy 503, which asks for the status to be checked first", async () => {
    settle(() => Response.json({ error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE }, { status: 503 }));

    expect(await screen.findByText(TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE)).toBeInTheDocument();
  });

  it.each(["amount_mismatch", "cancelled", "refunded", "not_found"])(
    "says a card payment was taken when the route answers %s, not that nothing was settled",
    async (outcome) => {
      settle(() => Response.json({ outcome, amountCents: 4500, clientSecret: null, reference: null }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        /^A card payment was received but was not put towards the group's bill\. Do not pay again/,
      );
    },
  );

  it.each([
    ["has nothing to pay with", { outcome: "ready", amountCents: 4500, clientSecret: null, reference: null }],
    ["it does not know", { outcome: "something_new", amountCents: 4500, clientSecret: null, reference: null }],
  ])("calls an answer that %s unconfirmed", async (_label, answer) => {
    settle(() => Response.json(answer));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^We could not confirm whether your request to settle the group went through\./,
    );
    expect(screen.queryByText("Card form")).not.toBeInTheDocument();
  });
});

describe("the group bookings module switched off since the page opened", () => {
  it.each([
    ["opening", openGroup, "Unable to open the group right now."],
    ["closing", closeGroup, "Unable to update the group right now."],
    ["settling", settle, /^The group's bill could not be settled or checked right now\. If you have just paid by card, do not pay again/],
  ] as const)("says what %s could not do, not a bare Not found", async (_label, submit, sentence) => {
    submit(() => Response.json({ error: "Not found" }, { status: 404 }));

    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
  });
});

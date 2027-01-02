// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

import { MemberGroupJoinPanel } from "@/app/(website-dynamic)/join/[code]/member-group-join-panel";
import type { GroupBookingSummary } from "@/lib/group-booking";
import { toGroupBookingSummaryResponse } from "@/lib/group-booking-summary-response";

const CODE = "ABCD2345";

/**
 * The route's response, built by the route's own serialiser from a summary, so
 * this fixture cannot carry a field the route does not send (#3672 review).
 */
function summary(overrides: Partial<GroupBookingSummary> = {}) {
  const paymentMode = overrides.paymentMode ?? "ORGANISER_PAYS";
  return toGroupBookingSummaryResponse({
    code: CODE,
    status: "OPEN",
    paymentMode,
    // #3672: how a member joining now pays; the group's mode unless paid.
    joinerPaymentMode: paymentMode,
    organiserFirstName: "Olive",
    lodgeName: "West Ridge Hut",
    checkIn: new Date("2026-07-01T00:00:00.000Z"),
    checkOut: new Date("2026-07-03T00:00:00.000Z"),
    joinDeadline: null,
    isJoinable: true,
    ...overrides,
  });
}

const family = {
  familyMembers: [
    {
      id: "self-1",
      firstName: "Mel",
      lastName: "Member",
      ageTier: "ADULT",
      relationship: "self",
      canBeBooked: true,
    },
    {
      id: "kid-1",
      firstName: "Kid",
      lastName: "Member",
      ageTier: "CHILD",
      relationship: "dependent",
      canBeBooked: true,
    },
  ],
};

function stubFetch(opts: {
  summary?: Record<string, unknown>;
  joinOk?: boolean;
  joinBody?: Record<string, unknown>;
  internetBankingEnabled?: boolean;
  bookingMessages?: Record<string, string>;
  bookingMessageTokens?: Record<string, string>;
}) {
  const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
    const u = String(url);
    if (u.includes("/api/booking-messages")) {
      return {
        ok: true,
        json: async () => ({
          messages: opts.bookingMessages ?? {},
          tokens: opts.bookingMessageTokens ?? {},
        }),
      } as Response;
    }
    if (u.includes("/join") && init?.method === "POST") {
      return {
        ok: opts.joinOk ?? true,
        json: async () => opts.joinBody ?? {},
      } as Response;
    }
    if (u.includes("/api/payments/options")) {
      return {
        ok: true,
        json: async () => ({
          methods: {
            stripe: { enabled: true },
            internetBanking: { enabled: opts.internetBankingEnabled ?? false },
          },
        }),
      } as Response;
    }
    if (u.includes("/api/members/family")) {
      return { ok: true, json: async () => family } as Response;
    }
    if (u.includes("/api/group-bookings/")) {
      return { ok: true, json: async () => opts.summary ?? summary() } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  pushMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MemberGroupJoinPanel", () => {
  it("pre-selects the member and confirms in place for ORGANISER_PAYS", async () => {
    stubFetch({
      joinBody: { bookingId: "b1", organiserSettled: true, requiresPayment: false },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    // The heading names the group's OWN lodge (from the summary), not the
    // static club-wide lodge name (#11).
    expect(await screen.findByText(/group at West Ridge Hut/)).toBeDefined();

    // Self is pre-selected (ticked button).
    const selfButton = await screen.findByRole("button", {
      name: /Mel Member \(You\)/,
    });
    expect(selfButton.textContent).toContain("✓");

    fireEvent.click(screen.getByRole("button", { name: /Join group/ }));

    expect(await screen.findByText(/You're in/)).toBeDefined();
    // ORGANISER_PAYS: no redirect to a pay page.
    expect(pushMock).not.toHaveBeenCalledWith(expect.stringContaining("/bookings/b1"));
  });

  // #3672 (`INV-PAY-109`): the organiser has already paid, so a member
  // joining now pays for their own beds, like any each-pays joiner.
  it("tells a joiner after the organiser has paid that they pay for themselves, and sends them to pay", async () => {
    const fetchMock = stubFetch({
      summary: summary({ paymentMode: "ORGANISER_PAYS", joinerPaymentMode: "EACH_PAYS_OWN" }),
      internetBankingEnabled: true,
      joinBody: { bookingId: "b1", organiserSettled: false, requiresPayment: true },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    expect(
      await screen.findByText(/Olive has already paid for the group, so you'll pay for your own beds/)
    ).toBeDefined();
    expect(screen.queryByText(/you won't be charged/)).toBeNull();
    // The member-pays payment choice is offered, as for any each-pays joiner.
    expect(screen.getByRole("button", { name: /Internet Banking/ })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Join and pay/ }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/bookings/b1");
    });
    const joinCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes("/join") && init?.method === "POST"
    );
    expect(JSON.parse((joinCall![1] as { body: string }).body).paymentMethod).toBe("stripe");
  });

  it("redirects to pay for an EACH_PAYS_OWN join", async () => {
    stubFetch({
      summary: summary({ paymentMode: "EACH_PAYS_OWN" }),
      joinBody: { bookingId: "b1", organiserSettled: false, requiresPayment: true },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    fireEvent.click(await screen.findByRole("button", { name: /Join and pay/ }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/bookings/b1");
    });
  });

  it("offers internet banking for EACH_PAYS_OWN and confirms in place with a reference", async () => {
    const fetchMock = stubFetch({
      summary: summary({ paymentMode: "EACH_PAYS_OWN" }),
      internetBankingEnabled: true,
      joinBody: { bookingId: "b1", organiserSettled: false, requiresPayment: true },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    // Pick internet banking, then join.
    fireEvent.click(await screen.findByRole("button", { name: /Internet Banking/ }));
    fireEvent.click(screen.getByRole("button", { name: /Join \(invoice by email\)/ }));

    // Confirms in place with the BOOKING- reference, no redirect to pay. The
    // reference now appears both in the explanatory sentence and the dedicated
    // "Payment reference" box, so match the box's exact value to stay unique.
    expect(await screen.findByText("BOOKING-B1")).toBeDefined();
    expect(pushMock).not.toHaveBeenCalledWith("/bookings/b1");

    // The join POST forwarded the internet_banking method.
    const joinCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes("/join") && init?.method === "POST"
    );
    expect(joinCall).toBeDefined();
    expect(JSON.parse((joinCall![1] as { body: string }).body).paymentMethod).toBe(
      "internet_banking"
    );
  });

  it("hides the internet banking option when the module is off", async () => {
    stubFetch({
      summary: summary({ paymentMode: "EACH_PAYS_OWN" }),
      internetBankingEnabled: false,
      joinBody: { bookingId: "b1", requiresPayment: true },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    await screen.findByRole("button", { name: /Join and pay/ });
    expect(screen.queryByRole("button", { name: /Internet Banking/ })).toBeNull();
  });

  // #2919 review round 2: the two payment-CHOICE bodies were still printed raw
  // beside the one that had been fixed. They only exist before the join is
  // submitted, so the post-submit "no braces" assertion below never saw them.
  it("fills in the merge fields of both payment choices before the join is submitted", async () => {
    stubFetch({
      summary: summary({ paymentMode: "EACH_PAYS_OWN" }),
      internetBankingEnabled: true,
      joinBody: { bookingId: "b1", organiserSettled: false, requiresPayment: true },
      bookingMessages: {
        "booking.payment.card.description":
          "Pay now to hold your bed at {{CLUB_LODGE_NAME}}.",
        "booking.payment.internetBanking.description":
          "{{CLUB_NAME}} will invoice you for {{CLUB_LODGE_NAME}}. Questions: {{SUPPORT_EMAIL}}.",
      },
      bookingMessageTokens: {
        CLUB_NAME: "Alpine Club",
        // The club default, which is NOT the lodge this group is at.
        CLUB_LODGE_NAME: "Default Lodge",
        SUPPORT_EMAIL: "support@example.test",
        BASE_URL: "https://example.test",
      },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    expect(
      await screen.findByText("Pay now to hold your bed at West Ridge Hut.")
    ).toBeDefined();
    expect(
      screen.getByText(
        "Alpine Club will invoice you for West Ridge Hut. Questions: support@example.test."
      )
    ).toBeDefined();
    expect(document.body.textContent).not.toContain("{{");
    expect(document.body.textContent).not.toContain("Default Lodge");
  });

  // #2919 review: the panel rendered this body with only {{paymentReference}}
  // substituted, so an operator who wrote {{CLUB_LODGE_NAME}} into it sent the
  // joiner literal braces.
  it("fills in every merge field in an edited payment message, naming the group's lodge", async () => {
    stubFetch({
      summary: summary({ paymentMode: "EACH_PAYS_OWN" }),
      internetBankingEnabled: true,
      joinBody: { bookingId: "b1", organiserSettled: false, requiresPayment: true },
      bookingMessages: {
        "paymentLink.internetBanking.description":
          "Transfer to {{CLUB_LODGE_NAME}} ({{CLUB_NAME}}) using {{paymentReference}}. Questions: {{SUPPORT_EMAIL}}.",
      },
      bookingMessageTokens: {
        CLUB_NAME: "Alpine Club",
        // The club default, which is NOT the lodge this group is at.
        CLUB_LODGE_NAME: "Default Lodge",
        SUPPORT_EMAIL: "support@example.test",
        BASE_URL: "https://example.test",
      },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    fireEvent.click(await screen.findByRole("button", { name: /Internet Banking/ }));
    fireEvent.click(screen.getByRole("button", { name: /Join \(invoice by email\)/ }));

    expect(
      await screen.findByText(
        "Transfer to West Ridge Hut (Alpine Club) using BOOKING-B1. Questions: support@example.test."
      )
    ).toBeDefined();
    expect(document.body.textContent).not.toContain("{{");
    expect(document.body.textContent).not.toContain("Default Lodge");
  });

  it("surfaces a join error from the API", async () => {
    stubFetch({
      joinOk: false,
      joinBody: { error: "You have already joined this group" },
    });

    render(<MemberGroupJoinPanel code={CODE} />);

    fireEvent.click(await screen.findByRole("button", { name: /Join group/ }));

    expect(
      await screen.findByText(/You have already joined this group/)
    ).toBeDefined();
  });
});

// `INV-HOST-060`: a child's night with no adult is asked about before joining.
describe("MemberGroupJoinPanel, a child with no adult", () => {
  const ASKED = {
    status: 409,
    body: { error: "A child stays with no adult.", code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: ["2026-07-01"], children: [{ name: "Kid Member", nights: ["2026-07-01"] }] } },
  };
  /** Answers each join in turn, and keeps what was sent. */
  function joinsAnswer(replies: Array<{ status: number; body: Record<string, unknown> }>, options: Parameters<typeof stubFetch>[0] = {}) {
    const base = stubFetch(options);
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "POST") return base(url, init);
      sent.push(JSON.parse(init.body!));
      const { status, body } = replies.shift()!;
      return { ok: status < 400, status, json: async () => body } as Response;
    }));
    return sent;
  }
  const askedOnce = async (label = /Join group/) => {
    render(<MemberGroupJoinPanel code={CODE} />);
    fireEvent.click(await screen.findByRole("button", { name: /Kid Member/ }));
    fireEvent.click(await screen.findByRole("button", { name: label }));
    await screen.findByText(/Kid Member: /);
  };

  it.each([
    ["the organiser pays", {}, /Join group/, { organiserSettled: true }],
    ["they pay by internet banking", { summary: summary({ paymentMode: "EACH_PAYS_OWN" }), internetBankingEnabled: true }, /Join \(invoice by email\)/, {}],
  ] as const)("shows the nights, takes a reason and then says it waits, with no reference or \"nothing to pay\", when %s", async (_who, options, label, reply) => {
    const sent = joinsAnswer([ASKED, { status: 201, body: { bookingId: "b1", status: "AWAITING_REVIEW", requiresPayment: false, ...reply } }], options);
    render(<MemberGroupJoinPanel code={CODE} />);
    fireEvent.click(await screen.findByRole("button", { name: /Kid Member/ }));
    if ("summary" in options) fireEvent.click(await screen.findByText("Internet Banking"));
    fireEvent.click(await screen.findByRole("button", { name: label }));
    await screen.findByText(/Kid Member: /);
    // The focus moves in an effect, which can run just after the text appears.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "Nights with no adult" })));
    expect(screen.queryByText(/taken to pay|won't be charged|How would you like to pay|Internet Banking/)).toBeNull();
    const button = screen.getByRole("button", { name: "Send to an officer" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/How will the child be looked after/), { target: { value: " Aunt " } });
    fireEvent.click(button);
    const waits = await screen.findByText("Sent to an officer");
    await waitFor(() => expect(document.activeElement).toBe(waits.closest("[tabindex]")));
    expect(sent.map((body) => body.adultSupervisionReason)).toEqual([undefined, "Aunt"]);
    expect(screen.queryByText(/You're in|Payment reference|nothing more to pay/)).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("drops the question when who is coming changes, and asks nothing of the new party", async () => {
    const sent = joinsAnswer([ASKED, { status: 201, body: { bookingId: "b1", status: "PAYMENT_PENDING", organiserSettled: true } }]);
    await askedOnce();
    fireEvent.change(screen.getByLabelText(/How will the child be looked after/), { target: { value: "Aunt" } });
    fireEvent.click(screen.getByRole("button", { name: /Mel Member/ }));
    expect(screen.queryByText(/Kid Member: /)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Join group/ }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).not.toHaveProperty("adultSupervisionReason");
  });

  it("asks a changed party for its own reason, never the one typed for the last", async () => {
    joinsAnswer([ASKED, ASKED]);
    await askedOnce();
    const box = () => screen.getByLabelText(/How will the child be looked after/) as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: "Aunt" } });
    fireEvent.click(screen.getByRole("button", { name: /Mel Member/ }));
    fireEvent.click(screen.getByRole("button", { name: /Join group/ }));
    await screen.findByText(/Kid Member: /);
    expect(box().value).toBe("");
  });

  it("goes back to an ordinary join when every night has an adult by then", async () => {
    joinsAnswer([ASKED, { status: 409, body: { error: "Every night now has an adult. You can join as usual.", code: "ADULT_SUPERVISION_NIGHTS_COVERED" } }]);
    await askedOnce();
    fireEvent.change(screen.getByLabelText(/How will the child be looked after/), { target: { value: "Aunt" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to an officer" }));
    expect(await screen.findByText(/You can join as usual/)).toBeDefined();
    expect(screen.getByRole("button", { name: /Join group/ })).toBeDefined();
    expect(screen.queryByText(/Kid Member: /)).toBeNull();
  });
});

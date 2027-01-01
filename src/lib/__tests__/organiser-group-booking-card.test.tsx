// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Stripe Elements components pull in @stripe/* which needs a live publishable
// key and a browser; stub them so the settle card renders in jsdom.
vi.mock("@/components/stripe/StripeProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="stripe-provider">{children}</div>
  ),
}));
vi.mock("@/components/stripe/PaymentForm", () => ({
  default: ({ returnUrl, onProcessing }: { returnUrl: string; onProcessing?: (id: string) => void }) => (
    <div data-testid="payment-form" data-return-url={returnUrl}>
      Card form
      <button type="button" onClick={() => onProcessing?.("pi_inpage")}>trigger-processing</button>
    </div>
  ),
}));

import { OrganiserGroupBookingCard } from "@/components/group-booking/organiser-group-booking-card";
import type { OrganiserGroupState } from "@/components/group-booking/organiser-group-booking-card";

function group(overrides: Partial<OrganiserGroupState> = {}): OrganiserGroupState {
  return {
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
        moneyReconciliation: {
          visibility: "VISIBLE",
          reconciliation: { state: "RECONCILED", reasons: [] },
        },
        isMember: true,
        paysOwn: false,
      },
    ],
    settlement: null,
    ...overrides,
  };
}

function stubFetch(opts: {
  internetBankingEnabled?: boolean;
  settleBody?: Record<string, unknown>;
  settleOk?: boolean;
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
    if (u.includes("/settle") && init?.method === "POST") {
      return {
        ok: opts.settleOk ?? true,
        json: async () => opts.settleBody ?? {},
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
    return { ok: false, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OrganiserGroupBookingCard settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("offers internet banking and shows the invoice reference after settling", async () => {
    const fetchMock = stubFetch({
      internetBankingEnabled: true,
      settleBody: {
        outcome: "invoice_sent",
        amountCents: 4500,
        childCount: 1,
        reference: "GROUP-ABCD1234",
      },
    });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group()}
      />
    );

    // The Internet Banking option appears once the module flag resolves.
    fireEvent.click(await screen.findByRole("button", { name: /Internet Banking/ }));
    fireEvent.click(
      screen.getByRole("button", { name: /Settle by invoice \(emailed\)/ })
    );

    // Confirms in place with the GROUP- reference, no Stripe form. The invoice
    // was only just asked for, so the card does not claim it was emailed (#3642).
    expect(await screen.findByText(/Your invoice is being prepared/)).toBeDefined();
    expect(screen.queryByText(/Invoice emailed/)).toBeNull();
    expect(screen.getByText(/GROUP-ABCD1234/)).toBeDefined();
    expect(screen.queryByTestId("payment-form")).toBeNull();

    const settleCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes("/settle") && init?.method === "POST"
    );
    expect(settleCall).toBeDefined();
    expect(
      JSON.parse((settleCall![1] as { body: string }).body).paymentMethod
    ).toBe("internet_banking");
  });

  // #3642: the pending invoice lived only in React state, so a reload offered
  // the Card / Internet Banking picker again over an invoice already emailed.
  it("shows a pending Internet Banking invoice from the server on a fresh load, with no method picker", async () => {
    const fetchMock = stubFetch({ internetBankingEnabled: true });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          settlement: {
            status: "PENDING",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: "GROUP-ABCD1234",
            invoiceDisplay: "emailed",
          },
        })}
      />
    );

    expect(await screen.findByText(/Invoice emailed/)).toBeDefined();
    expect(screen.getByText(/GROUP-ABCD1234/)).toBeDefined();
    // Wait for the module flag to resolve: the picker must still not appear.
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/api/payments/options"))
      ).toBe(true)
    );
    expect(screen.queryByRole("button", { name: /Internet Banking/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Settle group total/ })).toBeNull();
  });

  it("offers the method picker again once the server says no invoice is pending", async () => {
    stubFetch({ internetBankingEnabled: true });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          settlement: {
            status: "FAILED",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: null,
            invoiceDisplay: null,
          },
        })}
      />
    );

    expect(await screen.findByRole("button", { name: /Internet Banking/ })).toBeDefined();
    expect(screen.queryByText(/Invoice emailed/)).toBeNull();
  });

  // #3642: a joiner who joined after the invoice went out is named, and the
  // organiser is offered the replacement invoice rather than "pay it as sent".
  it("names the joiners not on the outstanding invoice and offers an updated one", async () => {
    const fetchMock = stubFetch({
      internetBankingEnabled: true,
      settleBody: {
        outcome: "invoice_sent",
        amountCents: 6500,
        childCount: 2,
        reference: "GROUP-ABCD1234",
      },
    });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{
          ...base,
          joiners: [
            ...base.joiners,
            { ...base.joiners[0], id: "j2", name: "Cam Late", status: "PAYMENT_PENDING", priceCents: 2000 },
          ],
          settlement: {
            status: "PENDING",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: "GROUP-ABCD1234",
            invoiceDisplay: "emailed",
          },
        }}
      />
    );

    expect(await screen.findByText(/Not on this invoice: Cam Late/)).toBeDefined();
    expect(screen.queryByText(/pay it as sent/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Send an updated invoice/ }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) => String(url).includes("/settle") && init?.method === "POST"
        )
      ).toBe(true)
    );
    const settleCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes("/settle") && init?.method === "POST"
    );
    expect(JSON.parse((settleCall![1] as { body: string }).body).paymentMethod).toBe(
      "internet_banking"
    );
  });

  // #3642 D1: a first settle commits the PAYMENT_PENDING joiners it covers; the
  // page's props still say PAYMENT_PENDING, and must not be read as "not on it".
  it("does not call the joiners a settle just paid for 'not on this invoice'", async () => {
    stubFetch({
      internetBankingEnabled: true,
      settleBody: { outcome: "invoice_sent", amountCents: 4500, childCount: 1, reference: "GROUP-ABCD1234" },
    });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{ ...base, joiners: base.joiners.map((j) => ({ ...j, status: "PAYMENT_PENDING" })) }}
      />
    );
    fireEvent.click(await screen.findByRole("button", { name: /Internet Banking/ }));
    fireEvent.click(screen.getByRole("button", { name: /Settle by invoice \(emailed\)/ }));

    expect(await screen.findByText(/Your invoice is being prepared/)).toBeDefined();
    expect(screen.queryByText(/Not on this invoice/)).toBeNull();
    expect(screen.queryByText(/don't pay it/)).toBeNull();
  });

  it("tells the organiser an invoice could not be raised and that card still works (#3642 D2)", async () => {
    stubFetch({ internetBankingEnabled: true });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          settlement: {
            status: "FAILED",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: null,
            invoiceDisplay: null,
            invoiceBlocked: true,
          },
        })}
      />
    );

    expect(
      (await screen.findByRole("status")).textContent
    ).toMatch(/couldn't prepare an invoice.*pay by card/);
  });

  it("says an invoice that failed to send has not been sent, and offers to try again", async () => {
    stubFetch({ internetBankingEnabled: true });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          settlement: {
            status: "PENDING",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: "GROUP-ABCD1234",
            invoiceDisplay: "failed",
          },
        })}
      />
    );

    expect(await screen.findByText(/Your invoice hasn't been sent yet/)).toBeDefined();
    expect(screen.queryByText(/Invoice emailed/)).toBeNull();
    expect(screen.getByRole("button", { name: /Try again/ })).toBeDefined();
  });

  it("never says everyone is confirmed while a joiner is still unpaid for", async () => {
    stubFetch({ internetBankingEnabled: true });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{
          ...base,
          joiners: [
            ...base.joiners.map((j) => ({ ...j, status: "PAID" })),
            { ...base.joiners[0], id: "j2", name: "Cam Late", status: "PAYMENT_PENDING", priceCents: 2000 },
          ],
          settlement: {
            status: "SUCCEEDED",
            amountCents: 4500,
            paidAt: "2026-07-01T00:00:00.000Z",
            internetBankingReference: null,
            invoiceDisplay: null,
          },
        }}
      />
    );

    expect(await screen.findByText(/Not paid for yet: Cam Late/)).toBeDefined();
    expect(screen.queryByText(/Everyone in your group is confirmed/)).toBeNull();
  });

  // #3672 (`INV-PAY-109`, owner option B): a joiner who arrived after the
  // organiser paid pays for themselves. The card says so, and never tells the
  // organiser to contact the club or pay for them.
  it("says a joiner after the payment pays for themselves, not that the organiser must sort them out", async () => {
    stubFetch({ internetBankingEnabled: true });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{
          ...base,
          joiners: [
            ...base.joiners.map((j) => ({ ...j, status: "PAID" })),
            {
              ...base.joiners[0],
              id: "j2",
              name: "Cam Late",
              status: "PAYMENT_PENDING",
              priceCents: 2000,
              paysOwn: true,
            },
          ],
          settlement: {
            status: "SUCCEEDED",
            amountCents: 4500,
            paidAt: "2026-07-01T00:00:00.000Z",
            internetBankingReference: null,
            invoiceDisplay: null,
          },
        }}
      />
    );

    expect(
      await screen.findByText(/Paying for themselves: Cam Late\. They were not in your payment, so they pay for their own places/)
    ).toBeDefined();
    expect(screen.getByText(/Everyone you paid for is confirmed/)).toBeDefined();
    expect(screen.queryByText(/Not paid for yet/)).toBeNull();
    expect(screen.queryByText(/Contact the club/)).toBeNull();
    expect(screen.queryByText(/Everyone in your group is confirmed/)).toBeNull();
  });

  // `INV-HOST-060`: a joiner an officer has yet to approve.
  it.each([[false, /They are not in this payment/], [true, /They were not in your payment\. If they are approved, they pay for their own places/]] as const)(
    "names a joiner waiting for an officer, and never says everyone is in or confirmed (organiser paid: %s)", async (paid, says) => {
      stubFetch({ internetBankingEnabled: false });
      const base = group();
      render(
        <OrganiserGroupBookingCard
          bookingId="booking-1"
          canOpenGroup={false}
          group={{
            ...base,
            joiners: [
              { ...base.joiners[0]!, status: paid ? "PAID" : "PAYMENT_PENDING" },
              { ...base.joiners[0]!, id: "j2", name: "Mia Waiting", status: "AWAITING_REVIEW", priceCents: 9900, paysOwn: paid },
            ],
            settlement: paid ? { status: "SUCCEEDED", amountCents: 4500, paidAt: null, internetBankingReference: null, invoiceDisplay: null } : null,
          }}
        />,
      );
      const notice = await screen.findByText(/Waiting for a Booking Officer: Mia Waiting/);
      expect(notice.textContent).toMatch(says);
      expect(screen.queryByText(/every joiner's beds|Everyone in your group|Paying for themselves/)).toBeNull();
      if (!paid) expect(screen.getByText(/Estimated total: \$45\.00/)).toBeDefined();
    });

  it("offers no payment when everyone who joined is waiting for an officer", async () => {
    stubFetch({ internetBankingEnabled: false });
    const base = group();
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={{ ...base, joiners: [{ ...base.joiners[0]!, status: "AWAITING_REVIEW" }] }} />);
    expect(await screen.findByText(/Waiting for a Booking Officer: Jo Member/)).toBeDefined();
    expect(screen.queryByRole("button", { name: /Settle/ })).toBeNull();
  });

  // #3672 review (correctness F3): the card reads "the organiser has paid"
  // from the one shared definition, so a partly refunded settlement is paid
  // here exactly as it is on the server, and a fully refunded one is not.
  it.each([
    ["PARTIALLY_REFUNDED", true],
    ["SUCCEEDED", true],
    ["REFUNDED", false],
  ])("treats a %s settlement on a live group as paid = %s", async (status, paid) => {
    stubFetch({ internetBankingEnabled: false });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{
          ...base,
          joiners: base.joiners.map((j) => ({ ...j, status: paid ? "PAID" : "CONFIRMED" })),
          settlement: {
            status,
            amountCents: 4500,
            paidAt: "2026-07-01T00:00:00.000Z",
            internetBankingReference: null,
            invoiceDisplay: null,
          },
        }}
      />
    );

    expect(await screen.findByText("Settle the group")).toBeDefined();
    if (paid) {
      expect(screen.getByText(/Everyone in your group is confirmed/)).toBeDefined();
      expect(screen.queryByText(/Pay for every joiner/)).toBeNull();
    } else {
      expect(screen.getByText(/Pay for every joiner/)).toBeDefined();
    }
  });

  it("offers no settle controls on a cancelled group, whatever its settlement says", async () => {
    stubFetch({ internetBankingEnabled: true });
    const base = group();

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={{
          ...base,
          status: "CANCELLED",
          settlement: {
            status: "PARTIALLY_REFUNDED",
            amountCents: 4500,
            paidAt: "2026-07-01T00:00:00.000Z",
            internetBankingReference: null,
            invoiceDisplay: null,
          },
        }}
      />
    );

    expect(await screen.findByText(/This group has been cancelled/)).toBeDefined();
    expect(screen.queryByText("Settle the group")).toBeNull();
    expect(screen.queryByText(/Pay for every joiner/)).toBeNull();
    expect(screen.queryByRole("button", { name: /pay/i })).toBeNull();
  });

  it("announces a settle error to assistive technology", async () => {
    stubFetch({ internetBankingEnabled: false, settleOk: false, settleBody: { error: "Nope" } });

    render(
      <OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />
    );

    fireEvent.click(await screen.findByRole("button", { name: /Settle group total/ }));

    expect((await screen.findByRole("alert")).textContent).toContain("Nope");
  });


  // #2919 review: both of this card's message bodies were printed with only
  // {{paymentReference}} substituted, so an edited body's other merge fields
  // reached the organiser as literal braces.
  it("fills in every merge field in the edited group messages, naming this booking's lodge", async () => {
    stubFetch({
      internetBankingEnabled: true,
      settleBody: {
        outcome: "invoice_sent",
        amountCents: 4500,
        childCount: 1,
        reference: "GROUP-ABCD1234",
      },
      bookingMessages: {
        "groupBooking.internetBanking.description":
          "One invoice for {{CLUB_LODGE_NAME}}, from {{CLUB_NAME}}.",
        "groupBooking.invoiceSent.description":
          "Emailed for {{CLUB_LODGE_NAME}}. Reference {{paymentReference}}; ask {{SUPPORT_EMAIL}}.",
      },
      bookingMessageTokens: {
        CLUB_NAME: "Alpine Club",
        // The club default, which is NOT the lodge this booking is at.
        CLUB_LODGE_NAME: "Default Lodge",
        SUPPORT_EMAIL: "support@example.test",
        BASE_URL: "https://example.test",
      },
    });

    const { unmount } = render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group()}
        lodgeName="Second Lodge"
      />
    );

    // The method-choice copy, before settling.
    expect(
      await screen.findByText("One invoice for Second Lodge, from Alpine Club.")
    ).toBeDefined();

    // The invoice-sent copy, once the server says the invoice was emailed
    // (#3642: never before). The card keeps its group in state, so it is
    // mounted afresh with the server's answer.
    unmount();
    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          settlement: {
            status: "PENDING",
            amountCents: 4500,
            paidAt: null,
            internetBankingReference: "GROUP-ABCD1234",
            invoiceDisplay: "emailed",
          },
        })}
        lodgeName="Second Lodge"
      />
    );

    expect(
      await screen.findByText(
        "Emailed for Second Lodge. Reference GROUP-ABCD1234; ask support@example.test."
      )
    ).toBeDefined();
    expect(document.body.textContent).not.toContain("{{");
    expect(document.body.textContent).not.toContain("Default Lodge");
  });

  it("hides the internet banking option and uses the card flow when the module is off", async () => {
    const fetchMock = stubFetch({
      internetBankingEnabled: false,
      settleBody: {
        outcome: "ready",
        amountCents: 4500,
        childCount: 1,
        clientSecret: "cs_settle_1",
      },
    });

    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group()}
      />
    );

    const settleButton = await screen.findByRole("button", {
      name: /Settle group total/,
    });
    expect(screen.queryByRole("button", { name: /Internet Banking/ })).toBeNull();

    fireEvent.click(settleButton);

    // Stripe Elements render for the card flow.
    expect(await screen.findByTestId("payment-form")).toBeDefined();

    await waitFor(() => {
      const settleCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url).includes("/settle") && init?.method === "POST"
      );
      expect(settleCall).toBeDefined();
      expect(
        JSON.parse((settleCall![1] as { body: string }).body).paymentMethod
      ).toBe("stripe");
    });
  });
});

/*
  #3278 — THE JOINER ROSTER IS OTHER MEMBERS' BOOKINGS.

  Each row is a different member's booking, rendered to the organiser. The
  stored-money verdict is officer-only (owner decision, 20 September 2026), so
  an ordinary organiser receives a WITHHELD view and the row prints the amount
  alone. The projection is where the gate is applied; this is the other half —
  that the card renders what it is handed and decides nothing itself.
*/
describe("OrganiserGroupBookingCard joiner money verdicts (#3278)", () => {
  beforeEach(() => {
    stubFetch({});
  });

  it("prints a joiner's amount with no review mark when the verdict was withheld", async () => {
    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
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
        })}
      />
    );

    expect(await screen.findByText("$45.00")).toBeTruthy();
    expect(screen.queryByText(/needs review/)).toBeNull();
  });

  it("qualifies the amount for an officer, without replacing it", async () => {
    render(
      <OrganiserGroupBookingCard
        bookingId="booking-1"
        canOpenGroup={false}
        group={group({
          joiners: [
            {
              id: "j1",
              name: "Jo Member",
              guestCount: 1,
              status: "CONFIRMED",
              priceCents: 4500,
              moneyReconciliation: {
                visibility: "VISIBLE",
                reconciliation: {
                  state: "UNRECONCILED",
                  reasons: ["HEADLINE_TOTAL_MISMATCH"],
                },
              },
              isMember: true,
              paysOwn: false,
            },
          ],
        })}
      />
    );

    expect(
      await screen.findByText(/\$45\.00.*recorded amount needs review/)
    ).toBeTruthy();
  });
});

// ALP-569: a card payment's result comes back to the settle route, never decided here.
describe("OrganiserGroupBookingCard Stripe redirect return", () => {
  const processingBody = { code: "PAYMENT_PROCESSING", error: "This payment is being processed." };
  const settleCalls = (fetchMock: ReturnType<typeof stubFetch>) =>
    fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/settle") && init?.method === "POST");

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => window.history.replaceState(null, "", "/"));

  function returnTo(status: string, surface = "group-settlement") {
    window.history.replaceState(
      null,
      "",
      `/bookings/booking-1?stripe_return=${surface}&payment_intent=pi_ret&payment_intent_client_secret=s&redirect_status=${status}`,
    );
  }

  it("asks the settle route about a returned card payment and shows its answer", async () => {
    returnTo("succeeded");
    const fetchMock = stubFetch({ settleBody: { outcome: "already_settled" } });
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />, {
      reactStrictMode: true,
    });
    // The joiner list on the page predates the payment, so it is not claimed
    // that everyone in the group is paid for.
    expect(await screen.findByText(/Everyone you paid for is confirmed/)).toBeDefined();
    expect(screen.queryByText(/Everyone in your group is confirmed/)).toBeNull();
    expect(settleCalls(fetchMock)).toHaveLength(1);
    expect(JSON.parse((settleCalls(fetchMock)[0][1] as { body: string }).body).paymentMethod).toBe("stripe");
    expect(window.location.search).toBe("");
  });

  it.each([
    ["by card", "Card", "Settle group total"],
    ["by bank transfer", "Internet Banking", "Settle by invoice (emailed)"],
  ])("shows what was paid, not the bill the page loaded with, when a settle %s finds it paid", async (_label, method, button) => {
    stubFetch({
      internetBankingEnabled: true,
      settleBody: { outcome: "already_settled", amountCents: 9000, reference: null },
    });
    const settlement = {
      status: "PENDING", amountCents: 7000, paidAt: null, internetBankingReference: null, invoiceDisplay: null,
    };
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group({ settlement })} />);
    fireEvent.click(await screen.findByText(method));
    fireEvent.click(await screen.findByRole("button", { name: button }));
    expect(await screen.findByText(/^Paid — \$90\.00\./)).toBeDefined();
    expect(screen.queryByText(/\$70\.00/)).toBeNull();
  });

  it("says a processing payment is being processed, not paid and not failed", async () => {
    returnTo("processing");
    stubFetch({ settleOk: false, settleBody: processingBody });
    // The settle route answers 409 for a processing intent.
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const res = await base(url as string, init as { method?: string });
      return String(url).includes("/settle") ? ({ ...res, status: 409 } as Response) : res;
    });
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />);
    expect(await screen.findByRole("status")).toHaveProperty("textContent", processingBody.error);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("payment-form")).toBeNull();
  });

  it("re-asks the settle route when an in-page confirmation resolves processing", async () => {
    const fetchMock = stubFetch({ settleBody: { outcome: "ready", clientSecret: "cs_1", amountCents: 4500 } });
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Pay .* by card|Settle/ }));
    const form = await screen.findByTestId("payment-form");
    expect(form.getAttribute("data-return-url")).toBe("http://localhost:3000/?stripe_return=group-settlement");
    fireEvent.click(screen.getByText("trigger-processing"));
    await waitFor(() => expect(settleCalls(fetchMock)).toHaveLength(2));
  });

  it("offers the settle again with a notice after a failed return", async () => {
    returnTo("failed");
    const fetchMock = stubFetch({});
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />);
    expect(await screen.findByText(/Your payment did not go through/)).toBeDefined();
    expect(settleCalls(fetchMock)).toHaveLength(0);
  });

  it("leaves another surface's return alone", async () => {
    returnTo("succeeded", "booking");
    const fetchMock = stubFetch({});
    render(<OrganiserGroupBookingCard bookingId="booking-1" canOpenGroup={false} group={group()} />);
    await screen.findByText(/Settle the group/);
    expect(settleCalls(fetchMock)).toHaveLength(0);
    expect(window.location.search).toContain("stripe_return=booking");
  });
});

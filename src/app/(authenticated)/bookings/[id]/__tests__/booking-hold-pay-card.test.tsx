// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));
vi.mock("../_components/internet-banking-payment-card", () => ({ InternetBankingPaymentCard: () => null }));
// Stripe's own frames; an uncontrolled box stands for the card the payer types.
vi.mock("@/components/stripe/StripeProvider", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/stripe/PaymentForm", () => ({
  default: ({ chargedAmountCents }: { chargedAmountCents: number }) => <label>Pay {chargedAmountCents} now<input /></label>,
}));
vi.mock("@/components/stripe/SetupForm", () => ({ default: () => <p>Save a card</p> }));

import { bookingAmountOwedCents } from "@/lib/booking-payment-state";
import { bindClubFormat } from "@/lib/club-format-bound";
import { EARLIER_PAYMENT_GOING_BACK } from "@/lib/payment-recovery-contract";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { render } from "@/lib/__tests__/support/club-time-render";
import { BookingPaymentCards } from "../_components/booking-payment-cards";
import { resolveBookingDetailPayment } from "../_lib/booking-detail-payment";

/**
 * `INV-HOST-058`: which card a hold shows its owner. The page's real payment figures
 * and its real cards together, so the card, its words, its amount and the route it
 * calls are one answer.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const guest = (id: string, nights: string[], consentStatus: string | null = null) =>
  ({ id, firstName: id, lastName: "Example", ageTier: "ADULT", consentStatus, nights: nights.map((night) => ({ stayDate: day(night) })) });
const hold = {
  id: "bk-1", memberId: "owner-1", status: "PENDING", hasNonMembers: false, nonMemberHoldUntil: null, organiserSettled: false,
  requiresAdminReview: false, adminReviewStatus: null, payment: null as object | null, parentBooking: null, deletedAt: null,
  checkIn: day("2026-09-04"), checkOut: day("2026-09-06"), finalPriceCents: 15_000, draftExpiresAt: null,
  creditsFromCancellation: [], refundRequests: [], manualRefundTasks: [],
  guests: [guest("Ada", ["2026-09-04"]), guest("Kid", ["2026-09-04", "2026-09-05"])],
};
const QUESTION = {
  error: "A child stays with no adult.",
  code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
  adultSupervision: { nights: ["2026-09-05"], children: [{ name: "Kid Example", nights: ["2026-09-05"] }] },
};
const fetchMock = vi.fn();

function page(change: Record<string, unknown> = {}, { creditCents = 0, narrativeState = "payable" } = {}) {
  const booking = { ...hold, ...change };
  const viewer = { isBookingOwner: true, canManageBooking: true, nonOwnerAdminViewer: false, canSeeOwnerCredit: true, refusalAudience: "member" } as never;
  const access = { isDeleted: false } as never;
  const party = { hasProvisionalChildren: false, isProvisionalChild: false, isFlaggedProvisional: false } as never;
  const owedCents = bookingAmountOwedCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: null, appliedCreditCents: creditCents });
  const payment = resolveBookingDetailPayment({
    booking: booking as never, modules: {} as never, viewer, access, party, narrativeState: narrativeState as never,
    amountOwed: { owedCents, dueCents: Math.max(0, owedCents), appliedCreditCents: creditCents },
  });
  return (
    <BookingPaymentCards
      booking={booking as never} waitlistPlace={{ position: null, pausedReason: null }} club={{} as never}
      money={bindClubFormat(CLUB_FORMAT_TEST)} viewer={viewer} access={access} party={party} payment={payment}
      messages={{ paymentRequiredDescription: "Payment is required to secure this booking." } as never}
    />
  );
}
const asked = () => fetchMock.mock.calls.map(([url]) => url);

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    Response.json(url.endsWith("create-setup-intent") ? { clientSecret: "seti_secret" } : { clientSecret: "pi_secret", chargedAmountCents: 15_000 }));
  vi.stubGlobal("fetch", fetchMock);
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the card a hold shows its owner", () => {
  it("with no non-member left is the payment card, and it asks about a child's nights", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(QUESTION, { status: 409 }));
    render(page());
    expect(screen.getByRole("heading", { name: "Complete Payment" })).toBeInTheDocument();
    expect(screen.getByText("Payment is required to secure this booking.")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Send to an officer" })).toBeInTheDocument();
    expect(asked()).toEqual(["/api/payments/create-payment-intent"]);
    expect(screen.queryByText(/save a payment method|Payment on hold|couldn't start/i)).toBeNull();
    expect(screen.queryByText(EARLIER_PAYMENT_GOING_BACK)).toBeNull();
  });

  it.each([
    ["every night has an adult", {}],
    ["an officer approved the nights", { requiresAdminReview: true, adminReviewStatus: "APPROVED" }],
    ["a card was saved while it still had a non-member", { payment: {
      id: "pay-1", status: "PENDING", source: "STRIPE", amountCents: 0, refundedAmountCents: 0, changeFeeCents: 0, transactions: [], refunds: [], recoveryOperations: [],
      manualRefundTasks: [], _count: { transactions: 0 }, stripeCustomerId: "cus_1", stripePaymentMethodId: "pm_1", stripeSetupIntentId: "seti_1",
    } }],
  ])("goes straight to payment when %s", async (_, change) => {
    render(page(change));
    expect(await screen.findByText("Pay 15000 now")).toBeInTheDocument();
    expect(asked()).toEqual(["/api/payments/create-payment-intent"]);
  });

  it("shows the amount the payment route charges: the price less the credit on it", () => {
    render(page({}, { creditCents: 4_000 }));
    expect(screen.getByText("Amount due").nextSibling).toHaveTextContent("$110.00");
  });

  it("with a non-member still on it saves a card for later", async () => {
    render(page({ hasNonMembers: true, nonMemberHoldUntil: day("2026-08-28") }));
    expect(screen.getByRole("heading", { name: "Save Payment Method" })).toBeInTheDocument();
    expect(await screen.findByText("Save a card")).toBeInTheDocument();
    expect(asked()).toEqual(["/api/payments/create-setup-intent"]);
    expect(screen.queryByRole("heading", { name: "Complete Payment" })).toBeNull();
  });

  it.each([
    ["the group organiser pays for it", { organiserSettled: true }, {}],
    ["its story says the organiser pays", {}, { narrativeState: "organiser_pays" }],
    ["an officer has yet to decide", { requiresAdminReview: true, adminReviewStatus: "PENDING" }, {}],
    ["it is free", { finalPriceCents: 0 }, {}],
    ["credit covers all of it", {}, { creditCents: 15_000 }],
  ])("is offered no card at all when %s", (_, change, facts) => {
    render(page(change, facts));
    expect(screen.queryByRole("heading")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("while the payment step is open", () => {
  it("a card being typed stays when the same nights and guests come back in another order, or an invited adult agrees", async () => {
    const { rerender } = render(page());
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "4242" } });
    const [ada, kid] = hold.guests;
    rerender(page({ guests: [{ ...kid, nights: [...kid!.nights].reverse() }, ada] }));
    expect(screen.getByRole("textbox")).toHaveValue("4242");
    rerender(page({ guests: [{ ...ada, consentStatus: "CONFIRMED" }, kid] }));
    expect(screen.getByRole("textbox")).toHaveValue("4242");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the question goes, and payment is tried again, once an invited adult agrees", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(QUESTION, { status: 409 }));
    const party = (answer: string) => ({ guests: [guest("Ada", ["2026-09-04", "2026-09-05"], answer), hold.guests[1]] });
    const { rerender } = render(page(party("PENDING")));
    await screen.findByRole("button", { name: "Send to an officer" });
    rerender(page(party("PENDING")));
    expect(screen.getByRole("button", { name: "Send to an officer" })).toBeInTheDocument();
    rerender(page(party("CONFIRMED")));
    await waitFor(() => expect(screen.getByText("Pay 15000 now")).toBeInTheDocument());
  });

  it("the question also says an earlier payment is going back to the card", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...QUESTION, previousPaymentRefunding: true }, { status: 409 }));
    render(page());
    expect(await screen.findByText(EARLIER_PAYMENT_GOING_BACK)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to an officer" })).toBeInTheDocument();
  });
});

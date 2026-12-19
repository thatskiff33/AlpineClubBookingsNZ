// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { PaymentSource } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpWidgetProvider } from "@/components/help-widget/help-widget-context";
import PaymentsPage from "@/app/(admin)/admin/finance/payments/page";
import { deriveSettlementKind } from "@/lib/admin-operational-state";
import { getCancellationSettlementBreakdown, refundedCentsReturned } from "@/lib/payment-status-display";

/**
 * ALP-941 (`INV-SSOT`): the payments screen draws its status badge from the
 * row's `paymentTaken`, which the list service works out with the one rule the
 * booking page asks (`bookingPaymentTaken`). The screen never decides it from
 * the payment's status, so a cancelled booking that took no payment is not
 * badged as kept or refunded here while the booking page says none was taken.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, push: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/admin/finance/payments",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/hooks/use-xero-status", () => ({ useXeroStatus: () => ({ connected: true }) }));
vi.mock("@/hooks/use-xero-org-short-code", () => ({
  useXeroOrgShortCode: () => ({ shortCode: null }),
}));

type CreditRow = { amountCents: number; description: string; type: string; restoredFromBookingId: string | null };

/**
 * A row as the payments service hands it to the screen. ALP-1001: its
 * settlement facts are the service's own derivations from the row's
 * `paymentTaken`, never hard-coded, so the chip and the settlement lines are
 * the ones a real row carries. `admin-payments-row-settlement.test.tsx` feeds
 * the service's actual output through the screen.
 */
function cancelledPayment({
  bookingStatus = "CANCELLED",
  creditsFromCancellation = [],
  appliedCreditCents = 0,
  source = PaymentSource.INTERNET_BANKING,
  ...overrides
}: {
  status: string;
  amountCents: number;
  refundedAmountCents: number;
  paymentTaken: boolean;
  bookingStatus?: string;
  creditsFromCancellation?: CreditRow[];
  appliedCreditCents?: number;
  source?: PaymentSource;
}) {
  const refundedReturnedCents = refundedCentsReturned(overrides);
  return {
    id: "pay-1",
    bookingId: "booking-1",
    source,
    reference: null,
    stripePaymentIntentId: null,
    xeroInvoiceId: null,
    xeroInvoiceNumber: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    lastUpdatedAt: "2026-06-20T00:00:00.000Z",
    xeroState: "none",
    xeroActivity: {
      failed: 0,
      partial: 0,
      pending: 0,
      latestOperationId: null,
      latestOperationStatus: null,
      latestOperationAt: null,
    },
    settlementKind: deriveSettlementKind({ ...overrides, credits: creditsFromCancellation, paymentSource: source }),
    appliedCreditCents,
    refundedReturnedCents,
    cancellationSettlement: getCancellationSettlementBreakdown(refundedReturnedCents, creditsFromCancellation),
    booking: {
      id: "booking-1",
      status: bookingStatus,
      checkIn: "2026-07-10",
      checkOut: "2026-07-12",
      creditsFromCancellation,
      member: { id: "member-1", firstName: "Aroha", lastName: "Ngata", email: "a@example.test" },
    },
    ...overrides,
  };
}

async function renderWith(payment: ReturnType<typeof cancelledPayment>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/manual-refund-tasks")
        ? Response.json({ tasks: [], dismissed: [], autoRefunded: [] })
        : Response.json({
            data: [payment],
            total: 1,
            page: 1,
            pageSize: 25,
            summary: { netCollectedCents: 0, refundedCents: 0, count: 1 },
          }),
    ),
  );
  render(
    <HelpWidgetProvider>
      <PaymentsPage />
    </HelpWidgetProvider>,
  );
  await screen.findAllByText(/Ngata/);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/admin/finance/payments status badge follows the row's paymentTaken (ALP-941)", () => {
  it("MUTATION: a never-paid payment a credit note marked partially refunded is not badged as refunded (#3924)", async () => {
    await renderWith(
      cancelledPayment({ status: "PARTIALLY_REFUNDED", amountCents: 10_000, refundedAmountCents: 2_000, paymentTaken: false }),
    );

    expect(screen.getAllByText("Cancelled - No Payment Taken").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Refunded to Card/)).not.toBeInTheDocument();
  });

  it("a cancellation paid wholly by account credit is not badged as retained", async () => {
    await renderWith(cancelledPayment({ status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0, paymentTaken: false }));

    expect(screen.getAllByText("Cancelled - No Payment Taken").length).toBeGreaterThan(0);
    expect(screen.queryByText("Cancelled - No Refund")).not.toBeInTheDocument();
  });

  it("control: the same rows keep their refund and retained badges when a payment was taken", async () => {
    await renderWith(
      cancelledPayment({ status: "PARTIALLY_REFUNDED", amountCents: 10_000, refundedAmountCents: 2_000, paymentTaken: true }),
    );
    // ALP-1009: an Internet Banking payment's refund names no card.
    expect(screen.getAllByText("Partially Refunded").length).toBeGreaterThan(0);
    cleanup();

    await renderWith(cancelledPayment({ status: "SUCCEEDED", amountCents: 10_000, refundedAmountCents: 0, paymentTaken: true }));
    expect(screen.getAllByText("Cancelled - No Refund").length).toBeGreaterThan(0);
  });
});

// ALP-1001: the list asked the rule for cancelled bookings only. A live
// booking's never-paid Internet Banking payment a credit note folded to
// PARTIALLY_REFUNDED (#3924) was badged "Partially Refunded to Card: Returned
// to the original payment method." No money was taken, and it was never a card.
describe("/admin/finance/payments status badge asks the rule for a live booking too (ALP-1001)", () => {
  const neverPaidLive = { bookingStatus: "CONFIRMED", status: "PARTIALLY_REFUNDED", amountCents: 10_000, refundedAmountCents: 2_000 };

  it("MUTATION: a live booking's never-paid payment is badged as no payment taken, never as refunded to a card", async () => {
    await renderWith(cancelledPayment({ ...neverPaidLive, paymentTaken: false }));

    expect(screen.getAllByText("No Payment Taken").length).toBeGreaterThan(0);
    expect(screen.getAllByText("No payment has been taken for this booking.").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Refunded to Card/)).not.toBeInTheDocument();
    expect(screen.queryByText("Returned to the original payment method.")).not.toBeInTheDocument();
    expect(screen.queryByText(/Card refund:/)).not.toBeInTheDocument();
  });

  it("control: the same live row keeps its refund badge when a payment was taken", async () => {
    await renderWith(cancelledPayment({ ...neverPaidLive, paymentTaken: true }));

    // ALP-1009: an Internet Banking payment's refund names no card, in the badge, chip or line.
    expect(screen.getAllByText("Partially Refunded").length).toBeGreaterThan(0);
    expect(screen.queryByText("No Payment Taken")).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Refund or credit:\s*\$20\.00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/to Card|Card refund/)).not.toBeInTheDocument();
  });
});

// ALP-1009: a paid Internet Banking payment reaches a refund status by a bank
// or cash hand-back, account credit or a Xero credit note, never by a card.
// The badge says "Refunded" with its sentence; the Settlement chip and its
// line, which carry no sentence, say "Refund or credit". A card payment's keep
// naming the card.
describe("/admin/finance/payments names a card only for a card payment's refund (ALP-1009)", () => {
  const paidRefunded = { status: "PARTIALLY_REFUNDED", amountCents: 10_000, refundedAmountCents: 2_000, paymentTaken: true };

  it("MUTATION: a paid Internet Banking payment's refund reads 'Partially Refunded' on the badge and 'Refund or credit' on the chip and line", async () => {
    await renderWith(cancelledPayment({ ...paidRefunded, source: PaymentSource.INTERNET_BANKING }));

    expect(screen.getAllByText("Partially Refunded").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Refund or credit").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^Refund or credit:\s*\$20\.00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/to Card|Card refund/)).not.toBeInTheDocument();
  });

  it("CONTROL: a card payment's refund keeps 'to Card' and 'Card refund'", async () => {
    await renderWith(cancelledPayment({ ...paidRefunded, source: PaymentSource.STRIPE }));

    expect(screen.getAllByText("Partially Refunded to Card").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Card refund").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Card refund:\s*\$20\.00/).length).toBeGreaterThan(0);
  });
});

// ALP-1001: a booking paid wholly by account credit, cancelled, whose credit
// the cancellation gave back. The badge said "nothing needed to be returned",
// and the restored amount was hidden because nothing was refunded on the payment.
describe("/admin/finance/payments shows credit a cancellation returned when no payment was taken (ALP-1001)", () => {
  const restore: CreditRow = {
    amountCents: 5_000,
    description: "Credit restored from cancelled booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: "booking-1",
  };
  const creditPaid = { status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0, paymentTaken: false };

  it("MUTATION: says the credit was returned, with the restored amount beside it", async () => {
    await renderWith(cancelledPayment({ ...creditPaid, appliedCreditCents: 5_000, creditsFromCancellation: [restore] }));

    expect(screen.getAllByText("Cancelled - Credit Returned").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(
        "No original payment was captured for this booking. The account credit used for it was returned to the member's account.",
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(/Restored credit:\s*\$50\.00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/nothing needed to be returned/)).not.toBeInTheDocument();
  });

  it("MUTATION: credit the cancellation kept is never 'nothing needed to be returned'", async () => {
    await renderWith(cancelledPayment({ ...creditPaid, appliedCreditCents: 5_000 }));

    expect(screen.getAllByText("Cancelled - Credit Not Returned").length).toBeGreaterThan(0);
    expect(screen.queryByText(/nothing needed to be returned/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Restored credit:/)).not.toBeInTheDocument();
  });

  it("control: with no credit applied, nothing was returned and no restored amount is shown", async () => {
    await renderWith(cancelledPayment(creditPaid));

    expect(screen.getAllByText("Cancelled - No Payment Taken").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/nothing needed to be returned/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Restored credit:/)).not.toBeInTheDocument();
  });

  it("control: a payment that was taken and kept keeps its retained badge, and shows the credit restored beside it", async () => {
    await renderWith(
      cancelledPayment({ status: "SUCCEEDED", amountCents: 10_000, refundedAmountCents: 0, paymentTaken: true, creditsFromCancellation: [restore] }),
    );

    expect(screen.getAllByText("Cancelled - No Refund").length).toBeGreaterThan(0);
    expect(screen.queryByText("Cancelled - Credit Returned")).not.toBeInTheDocument();
    expect(screen.getAllByText(/Restored credit:\s*\$50\.00/).length).toBeGreaterThan(0);
  });
});

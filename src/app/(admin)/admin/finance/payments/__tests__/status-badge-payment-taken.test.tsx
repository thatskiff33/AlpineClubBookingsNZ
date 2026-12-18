// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpWidgetProvider } from "@/components/help-widget/help-widget-context";
import PaymentsPage from "@/app/(admin)/admin/finance/payments/page";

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

function cancelledPayment(overrides: {
  status: string;
  amountCents: number;
  refundedAmountCents: number;
  paymentTaken: boolean;
}) {
  return {
    id: "pay-1",
    bookingId: "booking-1",
    source: "INTERNET_BANKING",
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
    settlementKind: "none",
    booking: {
      id: "booking-1",
      status: "CANCELLED",
      checkIn: "2026-07-10",
      checkOut: "2026-07-12",
      creditsFromCancellation: [],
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
    expect(screen.getAllByText("Partially Refunded to Card").length).toBeGreaterThan(0);
    cleanup();

    await renderWith(cancelledPayment({ status: "SUCCEEDED", amountCents: 10_000, refundedAmountCents: 0, paymentTaken: true }));
    expect(screen.getAllByText("Cancelled - No Refund").length).toBeGreaterThan(0);
  });
});

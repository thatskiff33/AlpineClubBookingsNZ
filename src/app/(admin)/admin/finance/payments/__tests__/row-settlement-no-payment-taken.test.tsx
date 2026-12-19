// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { HelpWidgetProvider } from "@/components/help-widget/help-widget-context";

/**
 * ALP-1001: one payments-list row must not contradict itself. A never-paid
 * Internet Banking payment of $100 that a Xero credit note folded to
 * PARTIALLY_REFUNDED with $20 "refunded" (#3924) took no money. Its badge says
 * "No Payment Taken"; its settlement chip, settlement lines and "paid,
 * refunded" line once said "Card refund", "Card refund: $20.00" and "$100.00
 * paid, $20.00 refunded or credited" beside it.
 *
 * The row's settlement facts are derived once, in the payments service
 * (`refundedCentsReturned`). This runs the REAL service over a mocked database
 * and renders the REAL screen from what it returns, so neither the chip nor a
 * line is a fixture's choice.
 */

const mocks = vi.hoisted(() => ({
  paymentFindMany: vi.fn(),
  memberCreditGroupBy: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    payment: { findMany: mocks.paymentFindMany },
    xeroSyncOperation: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    xeroObjectLink: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    clubTimeSettings: { findUnique: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) },
    manualRefundTask: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    paymentRecoveryOperation: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    memberCredit: { groupBy: mocks.memberCreditGroupBy },
    stripeDispute: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
  },
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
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

import { adminPaymentsQuerySchema, listAdminPayments } from "@/lib/admin-payments-service";
import PaymentsPage from "@/app/(admin)/admin/finance/payments/page";

/** A $100 Internet Banking payment a credit note reduced by $20; `capturedLedgerRows` 0 means it never took money. */
function bankPayment({
  bookingStatus,
  capturedLedgerRows,
  refundedAmountCents = 2_000,
}: {
  bookingStatus: string;
  capturedLedgerRows: number;
  refundedAmountCents?: number;
}) {
  return {
    id: "pay-1",
    bookingId: "booking-1",
    amountCents: 10_000,
    source: "INTERNET_BANKING",
    reference: null,
    status: refundedAmountCents > 0 ? "PARTIALLY_REFUNDED" : "PENDING",
    stripePaymentIntentId: null,
    xeroInvoiceId: null,
    xeroInvoiceNumber: null,
    refundedAmountCents,
    additionalAmountCents: 0,
    additionalPaymentStatus: null,
    createdAt: new Date("2026-06-15T00:00:00.000Z"),
    updatedAt: new Date("2026-06-15T00:00:00.000Z"),
    transactions: [],
    refunds: [],
    recoveryOperations: [],
    _count: { transactions: capturedLedgerRows },
    booking: {
      id: "booking-1",
      status: bookingStatus,
      deletedAt: null,
      organiserSettled: false,
      parentBookingId: null,
      checkIn: new Date("2026-08-01T00:00:00.000Z"),
      checkOut: new Date("2026-08-03T00:00:00.000Z"),
      creditsFromCancellation: [],
      creditsApplied: [],
      manualRefundTasks: [],
      member: { id: "member-1", firstName: "Aroha", lastName: "Ngata", email: "a@example.test" },
      organisation: null,
    },
  };
}

/** The service's response for one payment, as the screen receives it over JSON. */
async function serviceBody(payment: ReturnType<typeof bankPayment>) {
  mocks.paymentFindMany.mockResolvedValue([payment]);
  const result = await listAdminPayments(adminPaymentsQuerySchema(CLUB_FORMAT_TEST).parse({}));
  return JSON.parse(JSON.stringify(result.body)) as { data: Array<Record<string, unknown>> };
}

/** Renders the screen from the service's body and returns the payment's table row. */
async function renderRow(payment: ReturnType<typeof bankPayment>) {
  const body = await serviceBody(payment);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/manual-refund-tasks")
        ? Response.json({ tasks: [], dismissed: [], autoRefunded: [] })
        : Response.json(body),
    ),
  );
  render(
    <HelpWidgetProvider>
      <PaymentsPage />
    </HelpWidgetProvider>,
  );
  const [owner] = await screen.findAllByText(/Ngata/);
  const row = owner.closest("tr");
  if (!row) throw new Error("the payment's table row did not render");
  return within(row);
}

beforeEach(() => {
  mocks.memberCreditGroupBy.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a payments-list row that took no money shows no refund beside its badge (ALP-1001)", () => {
  it.each(["CONFIRMED", "CANCELLED"])(
    "MUTATION: a %s booking's never-paid payment has no card-refund chip, line or 'paid' figure",
    async (bookingStatus) => {
      const body = await serviceBody(bankPayment({ bookingStatus, capturedLedgerRows: 0 }));
      expect(body.data[0]).toMatchObject({
        paymentTaken: false,
        settlementKind: "none",
        refundedReturnedCents: 0,
        cancellationSettlement: { refundToOriginalMethodCents: 0 },
      });

      const row = await renderRow(bankPayment({ bookingStatus, capturedLedgerRows: 0 }));
      expect(row.getByText(bookingStatus === "CANCELLED" ? "Cancelled - No Payment Taken" : "No Payment Taken")).toBeInTheDocument();
      expect(row.queryByText(/Card refund/)).not.toBeInTheDocument();
      expect(row.queryByText(/\$100\.00 paid/)).not.toBeInTheDocument();
      expect(row.queryByText(/refunded or credited/)).not.toBeInTheDocument();
      // ALP-1008: the headline stays the stored net, and the line says what the $20 is.
      expect(row.getByText("$80.00")).toBeInTheDocument();
      expect(row.getByText("$100.00 invoiced, $20.00 credited by a Xero credit note; nothing paid")).toBeInTheDocument();
    },
  );

  it("CONTROL: the same payment with a captured ledger row took money, and keeps its refund", async () => {
    const row = await renderRow(bankPayment({ bookingStatus: "CONFIRMED", capturedLedgerRows: 1 }));

    // ALP-1009: a bank payment's refund names no card.
    expect(row.getAllByText("Refund or credit").length).toBeGreaterThan(0);
    expect(row.getByText(/^Refund or credit:\s*\$20\.00/)).toBeInTheDocument();
    expect(row.queryByText(/Card refund|to Card/)).not.toBeInTheDocument();
    expect(row.getByText("$100.00 paid, $20.00 refunded or credited")).toBeInTheDocument();
    expect(row.queryByText(/credited by a Xero credit note/)).not.toBeInTheDocument();
  });

  it("prints no credit-note line when a never-paid payment's stored refunded total is 0", async () => {
    const row = await renderRow(
      bankPayment({ bookingStatus: "CONFIRMED", capturedLedgerRows: 0, refundedAmountCents: 0 }),
    );

    expect(row.getByText("$100.00")).toBeInTheDocument();
    expect(row.queryByText(/credited by a Xero credit note/)).not.toBeInTheDocument();
    expect(row.queryByText(/nothing paid/)).not.toBeInTheDocument();
  });
});

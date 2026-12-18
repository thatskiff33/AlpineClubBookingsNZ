import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ALP-941 (`INV-SSOT`): the finance payments list hands its screen the answer
 * to "was a payment taken for this booking?" from the one rule the booking page
 * asks (`bookingPaymentTaken`), so the status badge on both screens agrees
 * about one booking. The list works it out from the capture evidence its
 * candidate read already loads for Net Collected, with no further query.
 * `finance-authoritative-consistency.test.ts` holds the badge itself, on this
 * list and in diagnostics, over one fixture.
 */

const mocks = vi.hoisted(() => ({
  paymentFindMany: vi.fn(),
  xeroSyncOperationFindMany: vi.fn(),
  xeroObjectLinkFindMany: vi.fn(),
  clubTimeSettingsFindUnique: vi.fn(),
  manualRefundTaskFindMany: vi.fn(),
  paymentRecoveryOperationFindMany: vi.fn(),
  memberCreditGroupBy: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    payment: { findMany: mocks.paymentFindMany },
    xeroSyncOperation: { findMany: mocks.xeroSyncOperationFindMany },
    xeroObjectLink: { findMany: mocks.xeroObjectLinkFindMany },
    clubTimeSettings: { findUnique: mocks.clubTimeSettingsFindUnique },
    manualRefundTask: { findMany: mocks.manualRefundTaskFindMany },
    paymentRecoveryOperation: { findMany: mocks.paymentRecoveryOperationFindMany },
    memberCredit: { groupBy: mocks.memberCreditGroupBy },
    // No payment on the page is disputed.
    stripeDispute: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
  },
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { adminPaymentsQuerySchema, listAdminPayments } from "@/lib/admin-payments-service";

function paymentRow(
  id: string,
  overrides: {
    source?: string;
    status?: string;
    amountCents?: number;
    refundedAmountCents?: number;
    capturedLedgerRows?: number;
  } = {},
) {
  return {
    id,
    bookingId: `booking-${id}`,
    amountCents: overrides.amountCents ?? 10_000,
    source: overrides.source ?? "STRIPE",
    reference: null,
    status: overrides.status ?? "SUCCEEDED",
    stripePaymentIntentId: null,
    xeroInvoiceId: null,
    xeroInvoiceNumber: null,
    refundedAmountCents: overrides.refundedAmountCents ?? 0,
    additionalAmountCents: 0,
    additionalPaymentStatus: null,
    updatedAt: new Date("2026-06-15T00:00:00.000Z"),
    transactions: [],
    refunds: [],
    recoveryOperations: [],
    _count: { transactions: overrides.capturedLedgerRows ?? 0 },
    booking: {
      id: `booking-${id}`,
      status: "CANCELLED",
      deletedAt: null,
      organiserSettled: false,
      parentBookingId: null,
      checkIn: new Date("2026-08-01T00:00:00.000Z"),
      checkOut: new Date("2026-08-03T00:00:00.000Z"),
      creditsFromCancellation: [],
      creditsApplied: [],
      manualRefundTasks: [],
      member: { id: "member-1", firstName: "Ada", lastName: "Member", email: "ada@example.com" },
    },
  };
}

type ListedPayment = { id: string; paymentTaken: boolean };

async function listed(rows: ReturnType<typeof paymentRow>[]): Promise<Map<string, ListedPayment>> {
  mocks.paymentFindMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) =>
    args?.where?.id?.in === undefined ? rows : rows.filter((r) => args.where!.id!.in!.includes(r.id)),
  );
  const result = await listAdminPayments(adminPaymentsQuerySchema(CLUB_FORMAT_TEST).parse({}));
  const body = result.body as { data: ListedPayment[] };
  return new Map(body.data.map((payment) => [payment.id, payment]));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.manualRefundTaskFindMany.mockResolvedValue([]);
  mocks.paymentRecoveryOperationFindMany.mockResolvedValue([]);
  mocks.memberCreditGroupBy.mockResolvedValue([]);
  mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
  mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
  mocks.clubTimeSettingsFindUnique.mockResolvedValue({ timeZone: "Pacific/Auckland" });
});

describe("the payments list tells its screen whether a payment was taken", () => {
  it("MUTATION: answers from the one rule, row by row", async () => {
    const rows = await listed([
      // Settled wholly by account credit: a $0 payment that "succeeded".
      paymentRow("credit-only", { amountCents: 0 }),
      // #3924: a never-paid Internet Banking payment a credit note moved to "partially refunded".
      paymentRow("never-paid", { source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", refundedAmountCents: 2_000 }),
      // The same status with a captured ledger row behind it: money was taken.
      paymentRow("paid-bank", {
        source: "INTERNET_BANKING",
        status: "PARTIALLY_REFUNDED",
        refundedAmountCents: 2_000,
        capturedLedgerRows: 1,
      }),
      // A card payment the cancellation policy kept in full.
      paymentRow("card-kept"),
    ]);

    expect(rows.get("credit-only")?.paymentTaken).toBe(false);
    expect(rows.get("never-paid")?.paymentTaken).toBe(false);
    expect(rows.get("paid-bank")?.paymentTaken).toBe(true);
    expect(rows.get("card-kept")?.paymentTaken).toBe(true);
  });

  it("reads the evidence in the reads it already made: two payment reads, as before", async () => {
    await listed([paymentRow("card-kept")]);

    expect(mocks.paymentFindMany).toHaveBeenCalledTimes(2);
  });
});

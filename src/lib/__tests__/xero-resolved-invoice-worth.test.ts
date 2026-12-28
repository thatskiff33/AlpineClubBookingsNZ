import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroSyncOperation } from "@prisma/client";

const mocks = vi.hoisted(() => ({ updateMany: vi.fn(), findFirst: vi.fn(), payment: vi.fn(), raise: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: { xeroSyncOperation: { updateMany: mocks.updateMany, findFirst: mocks.findFirst, findMany: vi.fn(async () => []) }, payment: { findUnique: mocks.payment } },
}));
vi.mock("@/lib/xero-primary-invoice-review-task", () => ({ raisePrimaryInvoiceReviewTask: mocks.raise }));

import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { markResolvedInXero } from "@/lib/xero-resolve-mark";
import { reviewResolvedInvoiceWorth } from "@/lib/xero-resolved-invoice-worth";

const row = (over: Partial<XeroSyncOperation> = {}) =>
  ({
    id: "op_1", status: "FAILED", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: "pay_1", queueType: "BOOKING_INVOICE", xeroObjectId: null,
    lastErrorCode: "XERO_WRITE_UNANSWERED", manuallyResolvedAt: null, correlationKey: buildXeroBookingInvoiceCorrelationKey("booking_1"),
    requestPayload: { invoices: [{ lineItems: [{ unitAmount: 120, quantity: 1 }, { unitAmount: 40, quantity: 2 }] }] }, ...over,
  }) as unknown as XeroSyncOperation;
const booking = (finalPriceCents: number, changeFeeCents = 0, status = "PAYMENT_PENDING") => mocks.payment.mockResolvedValue({ changeFeeCents, booking: { id: "booking_1", finalPriceCents, status } });

/** ALP-1198, review point 7: an officer keeps an invoice Xero never answered for, and the booking has changed since. */
describe("the worth of a booking invoice an officer resolves (ALP-1198, `INV-INT-058`)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findFirst.mockResolvedValue(null);
    booking(30_000);
  });

  it("raises the task for the difference, the change fee included, and nothing where they agree", async () => {
    await reviewResolvedInvoiceWorth(row(), "officer");
    expect(mocks.raise).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "UNDERBILLED", bookingId: "booking_1", gapCents: 10_000, resolved: { operationId: "op_1", askedCents: 20_000, worthCents: 30_000, cancelled: false } }));
    booking(15_000, 2_500);
    await reviewResolvedInvoiceWorth(row(), "officer");
    expect(mocks.raise).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "OVERBILLED", gapCents: -2_500 }));
    mocks.raise.mockClear();
    booking(17_500, 2_500);
    await reviewResolvedInvoiceWorth(row(), "officer");
    expect(mocks.raise).not.toHaveBeenCalled();
  });

  it("asks about the whole invoice of a booking cancelled since", async () => {
    booking(20_000, 0, "CANCELLED");
    await reviewResolvedInvoiceWorth(row(), "officer");
    expect(mocks.raise).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "OVERBILLED", gapCents: -20_000 }));
  });

  it.each([
    ["another invoice on the payment", { correlationKey: "supplementary:1" }],
    ["one Xero refused", { lastErrorCode: "400" }],
    ["one whose invoice the app recorded", { xeroObjectId: "inv_1" }],
  ])("is not asked about %s", async (_name, over) => {
    await reviewResolvedInvoiceWorth(row(over), "officer");
    expect(mocks.raise).not.toHaveBeenCalled();
  });

  it("MUTATION: takes the mark back where the task could not be written, so Resolve can be pressed again", async () => {
    mocks.raise.mockRejectedValueOnce(new Error("database down"));
    const resolvedAt = new Date("2026-06-20T00:00:00.000Z");
    const beside = { rows: [], retries: [] } as unknown as Parameters<typeof markResolvedInXero>[2];
    await expect(markResolvedInXero(row(), { id: "op_1", resolvedAt, reason: "Found it", resolvedById: "officer" }, beside)).rejects.toThrow("database down");
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "op_1", manuallyResolvedAt: resolvedAt },
      data: { manuallyResolvedAt: null, manuallyResolvedReason: null, manuallyResolvedById: null },
    });
  });
});

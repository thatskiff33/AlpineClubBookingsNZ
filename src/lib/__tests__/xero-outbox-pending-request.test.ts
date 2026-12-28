/**
 * ALP-1144 (`INV-INT-029`): a group settlement invoice's row names the joiners it
 * is about to bill. When its worker is refused before Xero and tries again, the
 * newer names stand. Every branch of the write is proved on PostgreSQL in
 * `xero-pending-request-transitions.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { returnOutboxRowToPending } from "@/lib/xero-outbox-pending-request";

describe("a group settlement invoice put back on the queue", () => {
  it("keeps the joiners the later run named, over the ones the request it claimed still carried", async () => {
    const claimed = { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: "settle_1", childBookingIds: ["child-a"] };
    const stored = { invoices: [{ type: "ACCREC" }], childBookingIds: ["child-a", "child-b"] };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const store = {
      xeroSyncOperation: {
        findUnique: vi.fn().mockResolvedValue({ queueType: "GROUP_SETTLEMENT_INVOICE", requestPayload: stored }),
        updateMany,
      },
    };

    await expect(
      returnOutboxRowToPending({
        operationId: "op_1",
        where: { status: "FAILED" },
        data: {},
        request: { keep: true, fallback: claimed },
        store: store as never,
      })
    ).resolves.toEqual({ outcome: "pending", requestWritten: true });

    expect(updateMany.mock.calls[0]?.[0].data).toEqual({
      status: "PENDING",
      requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: "settle_1", ...stored },
    });
  });
});

it("MUTATION: an extra invoice put back on the queue keeps the shares its stored lines itemise and whether its body is what went, never an earlier run's (ALP-1179)", async () => {
  const claimed = { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "bk1", priceDiffCents: 12000, changeFeeCents: 0, invoicesStoredAsSent: true, priceLines: { shareCount: 1 }, itemisedShareTaskIds: ["share-a"] };
  const stored = { invoices: [{ type: "ACCREC" }], invoicesStoredAsSent: false, priceLines: { shareCount: 2 }, itemisedShareTaskIds: ["share-a", "share-b"] };
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const store = { xeroSyncOperation: { findUnique: vi.fn().mockResolvedValue({ queueType: "SUPPLEMENTARY_INVOICE", status: "RUNNING", requestPayload: stored }), updateMany } };
  await returnOutboxRowToPending({ operationId: "op_1", where: {}, data: {}, request: { keep: true, fallback: claimed }, store: store as never });
  expect(updateMany.mock.calls[0]?.[0].data.requestPayload).toEqual({ ...claimed, ...stored });
});

/**
 * #5467 (`INV-CAP-048`): what a booking id that cannot key an entry does. Two
 * events must never share an id, or the second would be skipped as a duplicate.
 * The rest is proven on PostgreSQL in `member-notifications.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  booking: { findMany: vi.fn() },
  memberNotification: { createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) },
}));
const logError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/logger", () => ({ default: { error: logError, info: vi.fn(), warn: vi.fn() } }));

import { ensureWaitlistOfferNotifications, recordWaitlistOfferNotification } from "@/lib/member-notifications";

const offeredAt = new Date("2026-06-30T09:00:00.000Z");

beforeEach(() => db.booking.findMany.mockReset());

describe("a booking id that cannot key a notification", () => {
  it("is refused when the offer records its entry", async () => {
    await expect(
      recordWaitlistOfferNotification(db as never, { bookingId: "booking:1", offeredAt }),
    ).rejects.toThrow('booking "booking:1" is not an id');
    expect(db.memberNotification.createMany).not.toHaveBeenCalled();
  });

  it("does not stop the reconcile giving the other offers theirs", async () => {
    db.booking.findMany.mockResolvedValueOnce([
      { id: "booking:1", waitlistOfferedAt: offeredAt },
      { id: "booking2", waitlistOfferedAt: offeredAt },
    ]);
    await expect(ensureWaitlistOfferNotifications()).resolves.toBe(1);
    expect(db.memberNotification.createMany.mock.calls[0]![0].data).toEqual([
      { id: `waitlist-offer:booking2:${offeredAt.getTime()}`, kind: "waitlist-offer", bookingId: "booking2", eventAt: offeredAt },
    ]);
    expect(logError).toHaveBeenCalledWith({ bookingIds: ["booking:1"] }, expect.any(String));
  });
});

/**
 * The part-payment review's record of late cash (#3643, ALP-1117, `INV-PAY-108`),
 * on a fake store: what is noted, when a closed review reopens, and what happens
 * when the review moves between the read and the write. The overlaps themselves
 * run on PostgreSQL in `later-cash-after-cancel.realdb.test.ts`.
 */
import { ManualRefundTaskStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const audit = vi.hoisted(() => ({ recordManualRefundTaskReopenAudit: vi.fn(async () => {}) }));
vi.mock("@/lib/manual-refund-task-reopen-audit", () => audit);

import { routeLateCashToPartPaymentReview } from "@/lib/part-payment-review-cover";

const NOTED_AT = new Date("2026-06-20T00:00:00.000Z");
const review = (overrides: Record<string, unknown> = {}) => ({
  id: "review-1", bookingId: "booking-1", kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: null, raisedAmountCents: null,
  status: ManualRefundTaskStatus.OPEN, completedAt: null, completedByMemberId: null, note: null,
  partPaymentReviewXeroPaidAt: null, partPaymentReviewXeroPaidCents: null, lateCashXeroPaymentIds: [], booking: { memberId: "member-1" },
  ...overrides,
});
const dismissed = { status: ManualRefundTaskStatus.DISMISSED, completedAt: NOTED_AT, completedByMemberId: "officer-1" };
const noted = (cents: number, ...lateCashXeroPaymentIds: string[]) => ({ partPaymentReviewXeroPaidAt: NOTED_AT, partPaymentReviewXeroPaidCents: cents, lateCashXeroPaymentIds });

const findUnique = vi.fn();
const updateMany = vi.fn();
const route = (knownCents: number, complete = true, listedIds: string[] | null = null) =>
  routeLateCashToPartPaymentReview({ manualRefundTask: { findUnique, updateMany } } as never, {
    paymentId: "payment-1",
    eventInvoiceId: "invoice-1",
    cash: { knownCents, complete, listedIds },
  });

describe("late cash on a part-payment review (ALP-1117)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("routes nothing when no review names the payment", async () => {
    findUnique.mockResolvedValue(null);
    await expect(route(30_000)).resolves.toEqual({ routed: false });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("notes the first cash on an open review and leaves it open", async () => {
    findUnique.mockResolvedValue(review());
    await expect(route(12_000)).resolves.toEqual({ routed: true, taskId: "review-1", reopened: false, noted: true });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "review-1", status: "OPEN", partPaymentReviewXeroPaidAt: null },
      data: { partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"), partPaymentReviewXeroPaidCents: 12_000, lateCashXeroPaymentIds: [] },
    });
    expect(audit.recordManualRefundTaskReopenAudit).not.toHaveBeenCalled();
  });

  it("MUTATION: more cash than the note says is noted again, and a closed review goes back on the queue", async () => {
    findUnique.mockResolvedValue(review({ ...dismissed, ...noted(12_000) }));
    await expect(route(30_000)).resolves.toEqual({ routed: true, taskId: "review-1", reopened: true, noted: true });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "review-1", status: "DISMISSED", partPaymentReviewXeroPaidAt: NOTED_AT },
      data: expect.objectContaining({ partPaymentReviewXeroPaidCents: 30_000, status: "OPEN", completedAt: null, completedByMemberId: null }),
    });
    expect(audit.recordManualRefundTaskReopenAudit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the same cash again", 12_000, true],
    ["less cash than noted", 10_000, true],
    ["more cash that could not be read in full", 30_000, false],
  ])("writes nothing for %s", async (_name, cents, complete) => {
    findUnique.mockResolvedValue(review({ ...dismissed, ...noted(12_000, "first") }));
    await expect(route(cents, complete, ["first"])).resolves.toEqual({ routed: true, taskId: "review-1", reopened: false, noted: false });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a payment the review never listed, for less", 10_000, ["second"], noted(12_000, "first"), ["first", "second"]],
    ["a payment the review never listed, for the same", 12_000, ["second"], noted(12_000, "first"), ["first", "second"]],
    ["a lower total on a review noted before payments were recorded", 10_000, ["second"], noted(12_000), ["second"]],
  ])("MUTATION: %s puts a closed review back on the queue, and its payments are kept (ALP-1136)", async (_name, cents, listedIds, before, keptIds) => {
    findUnique.mockResolvedValue(review({ ...dismissed, ...before }));
    await expect(route(cents, true, listedIds)).resolves.toMatchObject({ reopened: true, noted: true });
    expect(updateMany.mock.calls[0][0]).toMatchObject({ data: { status: "OPEN", partPaymentReviewXeroPaidCents: cents, lateCashXeroPaymentIds: keptIds } });
  });

  it.each([
    ["the first payment back after another", 12_000, ["first"], noted(10_000, "first", "second"), true],
    ["the noted total on a review noted before payments were recorded", 12_000, ["second"], noted(12_000), false],
    ["a lower total whose payments Xero did not name", 10_000, null, noted(12_000, "first"), false],
  ])("%s: noted again is %s only for more money (ALP-1136)", async (_name, cents, listedIds, before, notedAgain) => {
    findUnique.mockResolvedValue(review({ ...dismissed, ...before }));
    await expect(route(cents, true, listedIds)).resolves.toMatchObject({ noted: notedAgain });
  });

  it("MUTATION: a list read in part is not kept, so the rest is still new when Xero gives it", async () => {
    findUnique.mockResolvedValue(review());
    await route(12_000, false, ["first"]);
    expect(updateMany.mock.calls[0][0]).toMatchObject({ data: { lateCashXeroPaymentIds: [] } });
  });

  it("MUTATION: a dismissal that lands between the read and the write is read again, and the review reopened with the cash", async () => {
    findUnique.mockResolvedValueOnce(review()).mockResolvedValueOnce(review(dismissed));
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    await expect(route(30_000)).resolves.toEqual({ routed: true, taskId: "review-1", reopened: true, noted: true });
    expect(updateMany.mock.calls.map(([args]) => (args as { where: { status: string } }).where.status)).toEqual(["OPEN", "DISMISSED"]);
  });

  it("MUTATION: a review that keeps moving fails the event, never answering that the cash was routed", async () => {
    findUnique.mockResolvedValue(review());
    updateMany.mockResolvedValue({ count: 0 });
    await expect(route(30_000)).rejects.toThrow(/nothing was written; a stored event is retried/);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });
});

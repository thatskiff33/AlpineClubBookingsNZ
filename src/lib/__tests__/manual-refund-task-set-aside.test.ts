/**
 * #5355 (`INV-PAY-175`, owner decision, 15 Nov 2026, comment 6888293958): the four-way Dismiss's doors against a fake
 * store. "Not now" (`setAsideManualRefundTask`) writes the three set-aside columns behind a status guard and nothing
 * else; the dispatcher (`dismissHandBackWithReason`) sends each answer to its own door, every one needing a note and
 * "paid another way" also bank or cash. The journal side is proved on PostgreSQL (`hand-back-dismiss-reasons.realdb.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  taskFindUnique: vi.fn(),
  taskUpdateMany: vi.fn(async () => ({ count: 1 })),
  taskFindMany: vi.fn(async (): Promise<unknown[]> => []),
  disputeFindMany: vi.fn(async (): Promise<unknown[]> => []),
  audit: vi.fn(async () => undefined),
  resolve: vi.fn(async () => ({ amountAmended: false, settlementRoute: null, stripeRefundId: null, invoiceReread: null as NeverArrivedReread | null })),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn({
      manualRefundTask: { findUnique: mocks.taskFindUnique, updateMany: mocks.taskUpdateMany, findMany: mocks.taskFindMany },
      stripeDispute: { findMany: mocks.disputeFindMany },
    }),
  },
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/manual-refund-task-resolution", () => ({ resolveManualRefundTask: mocks.resolve }));

import { SET_ASIDE_RACED_MESSAGE, setAsideManualRefundTask } from "@/lib/manual-refund-task-set-aside";
import { dismissHandBackWithReason } from "@/lib/manual-refund-task-dismiss-reason";
import { HAND_BACK_DISMISS_NOTE_REQUIRED, HAND_BACK_DISMISS_REASON_MESSAGE, HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, HAND_BACK_NEVER_ARRIVED_NOT_READ, HAND_BACK_NEVER_ARRIVED_RETRYING, type NeverArrivedReread, HAND_BACK_PAID_WAY_REQUIRED } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const TASK = {
  id: "task-1", bookingId: "booking-1", paymentId: "payment-1", status: "OPEN", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null as string | null,
  partPaymentReviewPaymentId: null, reason: "Booking booking-1 cancelled", amountCents: 8_000, raisedAmountCents: 8_000, createdAt: new Date("2026-06-01T00:00:00.000Z"),
  booking: { status: "CANCELLED", memberId: "member-1", organisation: null },
};
const setAside = () => setAsideManualRefundTask({ taskId: "task-1", note: "Waiting on bank details", actingMemberId: "officer-1" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskFindUnique.mockResolvedValue(TASK);
  mocks.taskUpdateMany.mockResolvedValue({ count: 1 });
  mocks.disputeFindMany.mockResolvedValue([]);
});

describe("not now (setAsideManualRefundTask)", () => {
  it("writes only the set-aside columns behind the OPEN guard, then its audit row", async () => {
    await setAside();

    // MUTATION: dropping `status: OPEN` from the where, or writing a status, fails here.
    expect(mocks.taskUpdateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "task-1", status: "OPEN" },
      data: { setAsideAt: expect.any(Date), setAsideNote: "Waiting on bank details", setAsideByMemberId: "officer-1" },
    });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "booking-payment.manual-refund-task.set-aside", category: "payment", entityId: "task-1", details: "Waiting on bank details",
      metadata: expect.objectContaining({ dismissReason: "not-now" }),
    }), expect.anything());
    expect(mocks.taskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.audit.mock.invocationCallOrder[0]!);
  });

  it("a claim lost to a closure answers 409 and writes no audit row", async () => {
    mocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(setAside()).rejects.toMatchObject({ status: 409, message: SET_ASIDE_RACED_MESSAGE });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("a task that is gone answers 404 before any write", async () => {
    mocks.taskFindUnique.mockResolvedValueOnce(null);
    await expect(setAside()).rejects.toMatchObject({ status: 404 });
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("a task already closed answers 409 before any write", async () => {
    mocks.taskFindUnique.mockResolvedValueOnce({ ...TASK, status: "COMPLETED" });
    await expect(setAside()).rejects.toMatchObject({ status: 409 });
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a card shortfall's part to check", { occurrenceKey: "cancel-card-shortfall:booking-1:check" }],
    ["a group organiser's hand-back", { occurrenceKey: "group-organiser-hand-back:settle-1" }],
  ])("refuses %s (400): its Dismiss asks no reason", async (_label, facts) => {
    mocks.taskFindUnique.mockResolvedValueOnce({ ...TASK, ...facts });
    await expect(setAside()).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_NOT_THIS_TASK });
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a disputed card payment's hand-back (INV-PAY-157's own rules)", async () => {
    mocks.disputeFindMany.mockResolvedValueOnce([{ bookingId: "booking-1", stripeDisputeId: "dp_1", status: "OPEN", amountCents: 8_000, paymentId: "payment-1" }]);
    await expect(setAside()).rejects.toMatchObject({ status: 400 });
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

describe("dismissHandBackWithReason sends each answer to its door", () => {
  const answer = (reason: "paid-another-way" | "club-keeps" | "raised-in-error" | "never-arrived" | "not-now", extra: { note?: string | null; handedBackInCash?: boolean | null } = {}) =>
    dismissHandBackWithReason({ taskId: "task-1", reason, note: extra.note === undefined ? "a note" : extra.note, handedBackInCash: extra.handedBackInCash ?? null, actingMemberId: "officer-1" }, CLUB_FORMAT_TEST);

  it("paid another way is the Mark paid completion, with the way it went back", async () => {
    await answer("paid-another-way", { handedBackInCash: true });
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      taskId: "task-1", resolution: "completed", note: "a note", confirmedAmountCents: null, handedBackInCash: true, dismissReason: "paid-another-way",
    }), CLUB_FORMAT_TEST);
  });

  it.each(["club-keeps", "raised-in-error"] as const)("%s is a dismissal carrying its reason", async (reason) => {
    await answer(reason);
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resolution: "dismissed", note: "a note", dismissReason: reason }), CLUB_FORMAT_TEST);
  });

  it.each([["read", null], [null, null], ["not-read", HAND_BACK_NEVER_ARRIVED_NOT_READ], ["retrying", HAND_BACK_NEVER_ARRIVED_RETRYING]] as const)("MUTATION: the money never arrived, its invoice %s: the officer is told what is left to do (ALP-1136)", async (invoiceReread, says) => {
    mocks.resolve.mockResolvedValueOnce({ amountAmended: false, settlementRoute: null, stripeRefundId: null, invoiceReread });
    const closed = HAND_BACK_DISMISS_REASON_MESSAGE["never-arrived"];
    await expect(answer("never-arrived")).resolves.toMatchObject({ message: says ? `${closed} ${says}` : closed });
    // The two are different instructions: one asks the officer to act, the other says the app will.
    expect(HAND_BACK_NEVER_ARRIVED_RETRYING).not.toMatch(/Sync from Xero now/);
    expect(HAND_BACK_NEVER_ARRIVED_NOT_READ).toMatch(/Sync from Xero now/);
  });

  it("not now never reaches the closure door", async () => {
    await answer("not-now");
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.taskUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("every answer needs a note, and paid another way bank or cash (400, nothing written)", async () => {
    await expect(answer("club-keeps", { note: "  " })).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_NOTE_REQUIRED });
    await expect(answer("not-now", { note: null })).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_NOTE_REQUIRED });
    await expect(answer("paid-another-way")).rejects.toMatchObject({ status: 400, message: HAND_BACK_PAID_WAY_REQUIRED });
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

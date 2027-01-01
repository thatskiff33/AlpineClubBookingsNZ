/**
 * ALP-1347 (`INV-PAY-190`): what an officer leaves out of a bank payment because a Stripe refund may have paid it is recorded as paid by that
 * refund. The dollars, and the journal, are proved on PostgreSQL in `card-refund-failed-after-bank-close.realdb.test.ts` and
 * `card-refund-dashboard-answer-journal.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const follow = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/card-refund-dashboard-answer-store", () => ({ followDashboardAnswersInJournal: follow }));

import type { DeadCardRefundOperation, DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { leaveToWarnedRefunds, planLeftToRefunds, warnedRefundsPaying } from "@/lib/card-refund-left-to-refunds";

const OWED = 8_000;
const operation = (over: object = {}) => ({
  id: "op", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, idempotencyKey: "payment_recovery_modification_refund_m", stripeKeyPrefix: "modify_dates_refund_m", bookingId: "b", paymentId: "pay",
  paymentTransactionId: null, amountCents: OWED, allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: OWED }], ...over,
}) as unknown as DeadCardRefundOperation;
const payment = { id: "pay", refunds: [{ stripeRefundId: "re_a", paymentTransactionId: "charge-1" }, { stripeRefundId: "re_b", paymentTransactionId: "charge-2" }, { stripeRefundId: "re_none", paymentTransactionId: null }] } as unknown as DeadCardRefundPayment;
const spare = (cents: Record<string, number>) => ({ cents: 0, paidByAnAnswer: false, centsByRefund: new Map(Object.entries(cents)) });
const paying = (stripeRefundId: string, cents: number, paymentTransactionId = "charge-1") => ({ stripeRefundId, paymentTransactionId, cents });
const pieces = (plan: ReturnType<typeof planLeftToRefunds>) => plan?.map(({ amountCents, paymentTransactionId, madeRefundId, failedRefundIds }) => [amountCents, paymentTransactionId, madeRefundId, failedRefundIds]);

beforeEach(() => follow.mockClear());

describe("what the warned refunds pay", () => {
  it("MUTATION: is never more than the bank payment leaves, nor than each has to spare", () => {
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000 }), 5_000)).toEqual([paying("re_a", 5_000)]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000 }), 6_000)).toEqual([paying("re_a", 5_000)]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000, re_b: 4_000 }), 6_000)).toEqual([paying("re_a", 5_000), paying("re_b", 1_000, "charge-2")]);
    expect(warnedRefundsPaying(payment, spare({ re_a: 5_000, re_b: 4_000 }), 5_000)).toEqual([paying("re_a", 5_000)]);
  });

  it("is nothing for a refund that names no card payment, or that the payment does not have", () => {
    expect(warnedRefundsPaying(payment, spare({ re_none: 5_000, re_gone: 5_000, re_b: 1_000 }), 5_000)).toEqual([paying("re_b", 1_000, "charge-2")]);
  });
});

describe("the plan they leave", () => {
  it("MUTATION: marks the piece each paid, and only what the row still sends names the refund that failed (#4312)", () => {
    const resends = operation({ allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: OWED, failedRefundIds: ["re_old"], stripeKeySuffix: "refused1" }] });
    expect(pieces(planLeftToRefunds(resends, [paying("re_a", 5_000)]))).toEqual([[3_000, "charge-1", undefined, ["re_old"]], [5_000, "charge-1", "re_a", undefined]]);
    // Paid whole, on its own charge or another.
    const whole = operation({ allocationPlan: [5_000, 3_000].map((amountCents) => ({ paymentTransactionId: "charge-1", amountCents, failedRefundIds: ["re_old"] })) });
    expect(pieces(planLeftToRefunds(whole, [paying("re_a", 5_000), paying("re_b", 3_000, "charge-2")]))).toEqual([[5_000, "charge-1", "re_a", undefined], [3_000, "charge-2", "re_b", undefined]]);
  });

  it("is none where the row keeps no plan", () => {
    expect(planLeftToRefunds(operation({ allocationPlan: null }), [paying("re_a", 5_000)])).toBeNull();
  });
});

describe("the write", () => {
  const leave = (count: number, over: object = {}) => {
    const updateMany = vi.fn(async () => ({ count }));
    const input = { operation: operation(), payment, spare: spare({ re_a: 5_000 }), ownCents: OWED, bankCents: 3_000, ...over };
    return { updateMany, done: leaveToWarnedRefunds({ paymentRecoveryOperation: { updateMany } } as never, {} as never, input) };
  };

  it("MUTATION: is on the row as it was read, and the journal follows it", async () => {
    const { updateMany, done } = leave(1);
    expect(await done).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: "op", status: "FAILED", attempts: 5, allocationPlan: { equals: [{ paymentTransactionId: "charge-1", amountCents: OWED }] } }), data: { allocationPlan: [expect.objectContaining({ amountCents: 3_000 }), expect.objectContaining({ amountCents: 5_000, madeRefundId: "re_a" })] } });
    expect(follow).toHaveBeenCalledWith(expect.anything(), expect.anything(), { paymentId: "pay" });
  });

  it("MUTATION: refuses the close where the row was written meanwhile, and the journal posts nothing", async () => {
    await expect(leave(0).done).rejects.toMatchObject({ status: 409 });
    expect(follow).not.toHaveBeenCalled();
  });

  it("is none where no warned refund pays any of it, or the row keeps no plan", async () => {
    for (const over of [{ spare: spare({}) }, { bankCents: OWED }, { operation: operation({ allocationPlan: null }) }]) {
      const { updateMany, done } = leave(1, over);
      expect(await done).toBe(false);
      expect(updateMany).not.toHaveBeenCalled();
    }
    expect(follow).not.toHaveBeenCalled();
  });
});

// #4104 (`INV-PAY-128`): the two ways a card refund's failure reaches the
// ledger writer - the refund-failed webhook and the payments cron's read-back.
// The writer itself, and the debt it keeps, are proven in
// `payment-transactions-refunds.test.ts`, `card-refund-failed-later.test.ts`
// and `card-refund-failed-later.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refundFindUnique: vi.fn(),
  refundFindMany: vi.fn(),
  refundUpdateMany: vi.fn(async () => ({ count: 1 })),
  findTransaction: vi.fn(),
  record: vi.fn(async () => ({})),
  recordOrganiserChild: vi.fn(async () => 0),
  recordFirstSeenRefusal: vi.fn(async () => true),
  recordSupersededGroup: vi.fn(async () => false),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    paymentRefund: { findUnique: mocks.refundFindUnique, findMany: mocks.refundFindMany, updateMany: mocks.refundUpdateMany },
  },
}));
vi.mock("@/lib/payment-transactions", () => ({
  findPaymentTransactionByIntentId: mocks.findTransaction,
  recordStripeRefundsAgainstTransaction: mocks.record,
}));
vi.mock("@/lib/stripe", () => ({ retrieveRefund: vi.fn() }));
vi.mock("@/lib/organiser-child-refund-executor", () => ({
  recordOrganiserChildRefundStatus: mocks.recordOrganiserChild,
  recordFirstSeenOrganiserChildRefusal: mocks.recordFirstSeenRefusal,
}));

vi.mock("@/lib/superseded-group-refund-journal", () => ({ recordRefusedSupersededGroupRefund: mocks.recordSupersededGroup }));

import type Stripe from "stripe";

import { reconcilePendingCardRefunds, recordRefusedCardRefund } from "@/lib/card-refund-status-sync";

const refund = (status: string, extra: Partial<Stripe.Refund> = {}) =>
  ({ id: "re_1", amount: 4_000, currency: "nzd", status, payment_intent: "pi_1", charge: "ch_1", ...extra }) as Stripe.Refund;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.refundFindUnique.mockResolvedValue(null);
  mocks.findTransaction.mockResolvedValue({ id: "txn-1", paymentId: "pay-1" });
});

describe("the refund-failed webhook's recorder", () => {
  it.each(["pending", "succeeded", "requires_action"])("records nothing for a refund Stripe reports %s: that is the charge.refunded sync's", async (status) => {
    expect(await recordRefusedCardRefund(refund(status))).toBe("not-refused");
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it.each(["failed", "canceled"])("records a %s refund it already holds against its own charge", async (status) => {
    mocks.refundFindUnique.mockResolvedValue({ paymentId: "pay-1", paymentTransactionId: "txn-1", stripePaymentIntentId: "pi_1" });
    expect(await recordRefusedCardRefund(refund(status))).toBe("recorded");
    expect(mocks.record).toHaveBeenCalledWith({
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund(status)],
      fallbackChargeId: "ch_1",
      fallbackPaymentIntentId: "pi_1",
    });
    expect(mocks.findTransaction).not.toHaveBeenCalled();
  });

  it("records a refund it has not seen yet against the charge its intent names (the event arrived first)", async () => {
    expect(await recordRefusedCardRefund(refund("failed"))).toBe("recorded");
    expect(mocks.findTransaction).toHaveBeenCalledWith({ paymentIntentId: "pi_1" });
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay-1", paymentTransactionId: "txn-1" }));
  });

  it("leaves an unknown refund on an unknown payment alone", async () => {
    mocks.findTransaction.mockResolvedValue(null);
    expect(await recordRefusedCardRefund(refund("failed"))).toBe("not-a-card-payment");
    expect(await recordRefusedCardRefund(refund("failed", { payment_intent: null }))).toBe("not-a-card-payment");
    expect(mocks.record).not.toHaveBeenCalled();
  });

  // #4518 (Ledger M6b): no row holds a superseded group payment's refund, only the journal.
  it("records in the journal the later failure of a refund only the journal holds, and asks it about no other", async () => {
    expect(await recordRefusedCardRefund(refund("failed"))).toBe("recorded");
    expect(mocks.recordSupersededGroup).not.toHaveBeenCalled();
    mocks.findTransaction.mockResolvedValue(null);
    mocks.recordSupersededGroup.mockResolvedValueOnce(true);
    expect(await recordRefusedCardRefund(refund("canceled"))).toBe("recorded");
    expect(mocks.recordSupersededGroup).toHaveBeenCalledExactlyOnceWith(refund("canceled"));
    expect(mocks.record).toHaveBeenCalledTimes(1);
  });

  // ALP-889: the cron reads an organiser child's refund back only while it is
  // pending, so a failure of one recorded `succeeded` reaches the ledger here alone.
  const organiserChildRow = (organiserSettled: boolean) => ({
    paymentId: "pay-child",
    paymentTransactionId: null,
    stripePaymentIntentId: "pi_combined",
    payment: { booking: { organiserSettled } },
  });

  it.each(["failed", "canceled"])("hands a %s organiser child's refund (no charge of its own) to its own writer (INV-PAY-114)", async (status) => {
    mocks.refundFindUnique.mockResolvedValue(organiserChildRow(true));
    expect(await recordRefusedCardRefund(refund(status))).toBe("recorded");
    expect(mocks.recordOrganiserChild).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay-child", stripePaymentIntentId: "pi_combined" }), refund(status));
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.findTransaction).not.toHaveBeenCalled();
  });

  it("leaves a refund with no charge of its own on a booking the organiser did not pay for alone", async () => {
    mocks.refundFindUnique.mockResolvedValue(organiserChildRow(false));
    expect(await recordRefusedCardRefund(refund("failed"))).toBe("not-a-card-payment");
    expect(mocks.recordOrganiserChild).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("lets an organiser child writer's failure through, so Stripe sends the event again", async () => {
    mocks.refundFindUnique.mockResolvedValue(organiserChildRow(true));
    mocks.recordOrganiserChild.mockRejectedValueOnce(new Error("lock timeout"));
    await expect(recordRefusedCardRefund(refund("failed"))).rejects.toThrow("lock timeout");
  });

  it("hands nothing that is not a refusal to the organiser child writer", async () => {
    mocks.refundFindUnique.mockResolvedValue(organiserChildRow(true));
    expect(await recordRefusedCardRefund(refund("succeeded"))).toBe("not-refused");
    expect(mocks.recordOrganiserChild).not.toHaveBeenCalled();
  });

  // ALP-889: refused before the executor has written the refund's own row.
  const keyed = (status: string, key = "organiser_child_refund_mod_1") =>
    refund(status, { metadata: { organiserChildRefundKey: key }, payment_intent: "pi_combined" });

  it.each(["failed", "canceled"])("hands a %s refund it has not seen, whose key names an organiser child's debt, to that debt's writer", async (status) => {
    expect(await recordRefusedCardRefund(keyed(status))).toBe("recorded");
    expect(mocks.recordFirstSeenRefusal).toHaveBeenCalledWith(keyed(status));
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.findTransaction).not.toHaveBeenCalled();
  });

  it("falls back to the charge its intent names when that key matches no debt on the payment", async () => {
    mocks.recordFirstSeenRefusal.mockResolvedValueOnce(false);
    mocks.findTransaction.mockResolvedValue(null);
    expect(await recordRefusedCardRefund(keyed("failed"))).toBe("not-a-card-payment");
    expect(mocks.findTransaction).toHaveBeenCalledWith({ paymentIntentId: "pi_combined" });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("asks the organiser child's writer nothing about a first-seen refund with no such key, or one it already holds", async () => {
    expect(await recordRefusedCardRefund(refund("failed", { metadata: { organiserChildRefundKey: "booking_refund_1" } }))).toBe("recorded");
    expect(await recordRefusedCardRefund(refund("failed"))).toBe("recorded");
    mocks.refundFindUnique.mockResolvedValue({ paymentId: "pay-1", paymentTransactionId: "txn-1", stripePaymentIntentId: "pi_1" });
    expect(await recordRefusedCardRefund(keyed("failed"))).toBe("recorded");
    expect(mocks.recordFirstSeenRefusal).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledTimes(3);
  });

  it("lets a first-seen refusal's write failure through, so Stripe sends the event again", async () => {
    mocks.recordFirstSeenRefusal.mockRejectedValueOnce(new Error("lock timeout"));
    await expect(recordRefusedCardRefund(keyed("failed"))).rejects.toThrow("lock timeout");
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("lets a write failure through, so the webhook answers 500 and Stripe sends it again", async () => {
    mocks.record.mockRejectedValueOnce(new Error("recovery mid-attempt"));
    await expect(recordRefusedCardRefund(refund("failed"))).rejects.toThrow("recovery mid-attempt");
  });
});

describe("the payments cron's read-back", () => {
  const row = (id: string, status = "pending") => ({
    stripeRefundId: id,
    paymentId: "pay-1",
    paymentTransactionId: "txn-1",
    status,
    stripePaymentIntentId: "pi_1",
  });

  it("reads only card refunds neither made nor refused, least recently read first", async () => {
    mocks.refundFindMany.mockResolvedValue([]);
    await reconcilePendingCardRefunds({ retrieveRefund: vi.fn() }, 25);
    expect(mocks.refundFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentTransactionId: { not: null }, status: { notIn: ["failed", "canceled", "succeeded"] } },
        orderBy: { updatedAt: "asc" },
        take: 25,
      }),
    );
  });

  it("records one whose status moved, stamps one still pending, and carries on past one it cannot read", async () => {
    mocks.refundFindMany.mockResolvedValue([row("re_failed"), row("re_still"), row("re_unreadable"), row("re_made")]);
    const retrieveRefund = vi.fn(async (id: string) => {
      if (id === "re_unreadable") throw new Error("Stripe down");
      if (id === "re_failed") return refund("failed", { id });
      if (id === "re_made") return refund("succeeded", { id });
      return refund("pending", { id });
    });
    expect(await reconcilePendingCardRefunds({ retrieveRefund: retrieveRefund as never })).toEqual({ checked: 4, moved: 2 });
    expect(mocks.record).toHaveBeenCalledTimes(2);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [expect.objectContaining({ id: "re_failed", status: "failed" })] }),
    );
    // The one still pending, and the one it could not read (ops 9), are stamped, so
    // the next run reads others first; guarded on the status it read.
    expect(mocks.refundUpdateMany).toHaveBeenCalledTimes(2);
    for (const id of ["re_still", "re_unreadable"]) {
      expect(mocks.refundUpdateMany).toHaveBeenCalledWith({ where: { stripeRefundId: id, status: "pending" }, data: { updatedAt: expect.any(Date) } });
    }
    // Each read bounded, with no retries (`retrieveRefund`'s sweep option).
    expect(retrieveRefund).toHaveBeenCalledWith("re_failed", { timeoutMs: 10_000 });
  });

  it("stops when its time budget is spent", async () => {
    mocks.refundFindMany.mockResolvedValue([row("re_a"), row("re_b")]);
    const retrieveRefund = vi.fn(async (id: string) => refund("pending", { id }));
    expect(await reconcilePendingCardRefunds({ retrieveRefund: retrieveRefund as never }, 25, 0)).toEqual({ checked: 0, moved: 0 });
    expect(retrieveRefund).not.toHaveBeenCalled();
  });
});

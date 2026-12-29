import { describe, expect, it, vi } from "vitest";
import { raiseFailedLaterRow } from "@/lib/card-refund-failed-later-row";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";

const failure = { bookingId: "booking", paymentId: "payment", paymentTransactionId: "charge-1", paymentIntentId: "pi_1", stripeRefundId: "re_hand", amountCents: 12_000 };
const slices = [
  { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "debt-1" },
  { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt-2" },
];
const transaction = (count = 1) => ({
  paymentRecoveryOperation: {
    createMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count })),
    findUniqueOrThrow: vi.fn(async () => ({ id: "raised" })),
  },
});

describe("the row owing a card refund that failed after its answer", () => {
  it("keeps each debt's slices and sums only what they paid, leaving any goodwill out", async () => {
    const tx = transaction();
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised-officer-answered", slices })).toEqual({
      outcome: "raised-officer-answered", operationId: "raised", bookingId: "booking", paymentIntentId: "pi_1", amountCents: 10_000, stripeRefundId: "re_hand",
    });
    expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      amountCents: 10_000, allocationPlan: slices, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, status: "PENDING",
      idempotencyKey: "card_refund_failed_later_re_hand", stripeKeyPrefix: "card_refund_failed_later_re_hand",
    })], skipDuplicates: true });
    expect(slices).toEqual([
      { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "debt-1" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt-2" },
    ]);
  });

  it("raises and alerts nothing when the failed refund already has its row", async () => {
    const tx = transaction(0);
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised-officer-answered", slices })).toBeNull();
    expect(tx.paymentRecoveryOperation.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it.each([null, "original-debt"])("keeps the existing single-debt raise with maker %s", async (madeBy) => {
    const tx = transaction();
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised", amountCents: 4_000, madeBy })).toMatchObject({ amountCents: 4_000 });
    expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      amountCents: 4_000, allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 4_000, madeByOperationId: madeBy }], attempts: 0,
    })], skipDuplicates: true });
  });
});

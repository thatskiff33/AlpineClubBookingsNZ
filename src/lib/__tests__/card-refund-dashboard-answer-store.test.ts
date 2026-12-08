// INV-PAY-176: the writer marks the one unmarked slice a dashboard refund
// adopts, and asks when two debts could be it. A slice already marked with
// another refund is not a second candidate.
import { describe, expect, it, vi } from "vitest";

import { applyDashboardRefundAnswers } from "@/lib/card-refund-dashboard-answer-store";

const RAISED = new Date("2026-06-20T00:00:00.000Z");
const CREATED = Math.floor(RAISED.getTime() / 1000) + 30;

function operation(over: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    status: "FAILED",
    attempts: 5,
    amountCents: 4_000,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000 }],
    createdAt: RAISED,
    processingStartedAt: null,
    idempotencyKey: "payment_recovery_modification_refund_mod-1",
    type: "REFUND_BOOKING_MODIFICATION",
    bookingId: "booking-1",
    ...over,
  };
}

function refund(id = "re_dash") {
  return { id, amount: 4_000, status: "succeeded", created: CREATED, metadata: {} };
}

function txFor(rows: ReturnType<typeof operation>[], answers: unknown[] = []) {
  const created: unknown[] = [];
  const updates: unknown[] = [];
  const audits: unknown[] = [];
  const tx = {
    paymentRecoveryOperation: {
      findMany: vi.fn(async () => rows),
      updateMany: vi.fn(async (args: unknown) => {
        updates.push(args);
        return { count: 1 };
      }),
    },
    cardRefundDashboardAnswer: {
      findMany: vi.fn(async () => answers),
      create: vi.fn(async (args: { data: unknown }) => {
        created.push(args.data);
        return {};
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    payment: { findUnique: vi.fn(async () => ({ bookingId: "booking-1" })) },
    auditLog: {
      create: vi.fn(async (args: unknown) => {
        audits.push(args);
        return {};
      }),
    },
  };
  return { tx, created, updates, audits };
}

describe("applyDashboardRefundAnswers", () => {
  it("marks the one matching slice and closes an exhausted row", async () => {
    const { tx, created, updates, audits } = txFor([operation()]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.plans.get("op-1")).toMatchObject([{ madeRefundId: "re_dash" }]);
    expect(result.holdingByOperation.size).toBe(0);
    expect(updates[0]).toMatchObject({ data: { status: "SUCCEEDED", lastError: "A Stripe refund made outside the app paid this debt." } });
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash", answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 });
    expect(audits).toHaveLength(1);
  });

  it("does not close the row the runner is sending", async () => {
    const { tx, updates } = txFor([operation()]);
    await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
      inFlightOperationId: "op-1",
    });
    expect(updates[0]).toMatchObject({ data: { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] } });
    expect((updates[0] as { data: { status?: string } }).data.status).toBeUndefined();
  });

  it("asks, and writes no plan, when two debts match the same refund", async () => {
    const { tx, created, updates } = txFor([
      operation(),
      operation({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2" }),
    ]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(updates).toHaveLength(0);
    expect(result.holdingByOperation.get("op-1")).toEqual(["re_dash"]);
    expect(result.holdingByOperation.get("op-2")).toEqual(["re_dash"]);
    expect(created).toEqual([
      expect.objectContaining({ stripeRefundId: "re_dash", answered: false, paymentRecoveryOperationId: null }),
    ]);
  });

  it("adopts the unmarked slice when another slice of the same amount is already marked", async () => {
    const { tx, updates } = txFor([
      operation({
        amountCents: 8_000,
        allocationPlan: [
          { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_other" },
          { paymentTransactionId: "txn-1", amountCents: 4_000 },
        ],
      }),
    ]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.adoptedByOperation.get("op-1")).toEqual([{ refundId: "re_dash", sliceIndex: 1 }]);
    const plan = (updates[0] as { data: { allocationPlan: Array<{ madeRefundId?: string }> } }).data.allocationPlan;
    expect(plan.map((slice) => slice.madeRefundId)).toEqual(["re_other", "re_dash"]);
  });

  it("keeps a debt already named by a stored answer, reading the operation column", async () => {
    const { tx, updates } = txFor([operation()], [{
      id: "ans-1",
      stripeRefundId: "re_kept",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    }]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund("re_other")],
    });
    expect(updates).toHaveLength(0);
    expect(result.adoptedByOperation.size).toBe(0);
    expect(result.holdingByOperation.get("op-1")).toEqual(["re_other"]);
  });

  it("does nothing when the client has no answer table", async () => {
    const tx = { paymentRecoveryOperation: { findMany: vi.fn(), updateMany: vi.fn() } };
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.plans.size).toBe(0);
    expect(tx.paymentRecoveryOperation.findMany).not.toHaveBeenCalled();
  });
});

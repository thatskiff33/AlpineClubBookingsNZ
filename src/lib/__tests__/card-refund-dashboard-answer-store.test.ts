// INV-PAY-176: the writer marks the one unmarked slice a dashboard refund
// adopts, and asks when two debts could be it. A slice already marked with
// another refund is not a second candidate.
import { describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { applyDashboardRefundAnswers, dashboardRefundChoicesByOperation } from "@/lib/card-refund-dashboard-answer-store";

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
    paymentRefund: {
      findUnique: vi.fn(async () => ({ paymentId: "pay-1", stripeCreatedAt: new Date(CREATED * 1000) })),
    },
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

  it("asks, and does not mark, the row the runner is sending, so the hold still stops that send", async () => {
    const { tx, updates, created } = txFor([operation()]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
      inFlightOperationId: "op-1",
    });
    expect(updates).toHaveLength(0);
    expect(result.holdingByOperation.get("op-1")).toEqual(["re_dash"]);
    expect(created[0]).toMatchObject({ answered: false, stripeRefundId: "re_dash" });
  });

  it("does not mark a failed-later re-send, so the failed refund's note does not cover the dashboard refund", async () => {
    const { tx, updates, created } = txFor([operation({ idempotencyKey: "card_refund_failed_later_re_failed" })]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(updates).toHaveLength(0);
    expect(result.adoptedByOperation.size).toBe(0);
    expect(created[0]).toMatchObject({ answered: false, stripeRefundId: "re_dash" });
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

  it("asks, and writes no plan, when the only amount match has its slices on another charge", async () => {
    const { tx, created, updates } = txFor([
      operation({ id: "op-other", allocationPlan: [{ paymentTransactionId: "txn-other", amountCents: 4_000 }] }),
    ]);
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(updates).toHaveLength(0);
    expect(result.holdingByOperation.get("op-other")).toEqual(["re_dash"]);
    expect(result.adoptedByOperation.size).toBe(0);
    expect(created[0]).toMatchObject({ answered: false, paymentRecoveryOperationId: null });
  });

  it("adopts one exhausted organiser-child debt on the charge's intent without marking a plan", async () => {
    const child = operation({
      id: "op-child",
      idempotencyKey: "organiser_child_refund_mod_1",
      allocationPlan: [{ paymentTransactionId: "organiser_child_refund_mod_1", amountCents: 4_000 }],
    });
    const { tx, created, updates } = txFor([]);
    tx.paymentRecoveryOperation.findMany = vi.fn(async (args: { where?: { paymentIntentId?: string } }) =>
      args?.where?.paymentIntentId ? [child] : [],
    );
    (tx as { paymentTransaction: { findUnique: ReturnType<typeof vi.fn> } }).paymentTransaction = {
      findUnique: vi.fn(async () => ({ stripePaymentIntentId: "pi_group" })),
    };
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(updates).toHaveLength(0);
    expect(result.adoptedByOperation.get("op-child")).toEqual([{ refundId: "re_dash", sliceIndex: null }]);
    expect(result.holdingByOperation.size).toBe(0);
    expect(created[0]).toMatchObject({
      answered: true,
      paymentId: "pay-1",
      paymentRecoveryOperationId: "op-child",
      sliceIndex: null,
    });
  });

  it("does not adopt an organiser-child debt the runner may still send", async () => {
    const child = operation({
      id: "op-child",
      status: "PENDING",
      attempts: 1,
      idempotencyKey: "organiser_child_refund_mod_1",
      allocationPlan: [{ paymentTransactionId: "organiser_child_refund_mod_1", amountCents: 4_000 }],
    });
    const { tx, created } = txFor([]);
    tx.paymentRecoveryOperation.findMany = vi.fn(async (args: { where?: { paymentIntentId?: string } }) =>
      args?.where?.paymentIntentId ? [child] : [],
    );
    (tx as { paymentTransaction: { findUnique: ReturnType<typeof vi.fn> } }).paymentTransaction = {
      findUnique: vi.fn(async () => ({ stripePaymentIntentId: "pi_group" })),
    };
    const result = await applyDashboardRefundAnswers(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.adoptedByOperation.size).toBe(0);
    expect(created).toHaveLength(0);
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

describe("which debts are offered an open question", () => {
  it("offers it only on a debt raised at or before the refund", async () => {
    const answer = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: false,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const findAnswers = vi.spyOn(prisma.cardRefundDashboardAnswer, "findMany").mockResolvedValue([answer] as never);
    const findRefunds = vi.spyOn(prisma.paymentRefund, "findMany").mockResolvedValue([
      { stripeRefundId: "re_dash", stripeCreatedAt: new Date(CREATED * 1000) },
    ] as never);
    const findOps = vi.spyOn(prisma.paymentRecoveryOperation, "findMany").mockResolvedValue([] as never);
    try {
      const choices = await dashboardRefundChoicesByOperation([
        { operationId: "op-early", paymentId: "pay-1", raisedAtMs: RAISED.getTime() },
        { operationId: "op-late", paymentId: "pay-1", raisedAtMs: (CREATED + 120) * 1000 },
      ]);
      expect(choices.get("op-early")).toEqual([{ stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }]);
      expect(choices.has("op-late")).toBe(false);
      findRefunds.mockResolvedValue([{ stripeRefundId: "re_dash", stripeCreatedAt: null }] as never);
      const withoutTime = await dashboardRefundChoicesByOperation([
        { operationId: "op-early", paymentId: "pay-1", raisedAtMs: RAISED.getTime() },
        { operationId: "op-late", paymentId: "pay-1", raisedAtMs: (CREATED + 120) * 1000 },
      ]);
      expect(withoutTime.get("op-early")?.[0]?.state).toBe("ask");
      expect(withoutTime.get("op-late")?.[0]?.state).toBe("ask");
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
      findOps.mockRestore();
    }
  });
});

describe("an officer's answer", () => {
  function question() {
    return {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: false,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
  }

  function withTransaction(tx: object) {
    return vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (client: object) => Promise<unknown>) => fn(tx)) as never);
  }

  it("marks the one slice of the debt they name, and does not send the card again", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const { tx, updates, audits } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await answerDashboardRefund({
      operationId: "op-1",
      stripeRefundId: "re_dash",
      actingMemberId: "member-1",
      expectedOwedCents: 4_000,
      paysNone: false,
    });
    expect(updates[0]).toMatchObject({ data: { allocationPlan: [{ madeRefundId: "re_dash" }], status: "SUCCEEDED" } });
    expect(audits[0]).toMatchObject({ data: { action: "booking-payment.card-refund.dashboard-answer", actorMemberId: "member-1" } });
    spy.mockRestore();
  });

  it("refuses to name a debt when the refund has no Stripe time", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const { tx, updates } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    tx.paymentRefund.findUnique = vi.fn(async () => ({ paymentId: "pay-1", stripeCreatedAt: null }));
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 4_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(updates).toHaveLength(0);
    spy.mockRestore();
  });

  it("refuses a debt raised after the dashboard refund, so the hold on the earlier debts stays", async () => {
    const op = {
      ...operation({
        idempotencyKey: "organiser_child_refund_mod_1",
        createdAt: new Date((CREATED + 120) * 1000),
      }),
      paymentId: "pay-1",
    };
    const { tx, updates } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 4_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(updates).toHaveLength(0);
    spy.mockRestore();
  });

  it("refuses to record an ordinary debt that has no slice on this charge", async () => {
    const op = {
      ...operation({
        idempotencyKey: "group_settlement_refund_recovery_set-1",
        allocationPlan: [{ paymentTransactionId: "txn-other", amountCents: 4_000 }],
      }),
      paymentId: "pay-1",
      paymentIntentId: null,
    };
    const { tx, updates } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 4_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(updates).toHaveLength(0);
    spy.mockRestore();
  });

  it("records that the refund paid none of these debts, and leaves the row open", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const { tx, updates, audits } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await answerDashboardRefund({
      operationId: "op-1",
      stripeRefundId: "re_dash",
      actingMemberId: "member-1",
      expectedOwedCents: 4_000,
      paysNone: true,
    });
    expect(updates).toHaveLength(0);
    expect(audits[0]).toMatchObject({ data: { action: "booking-payment.card-refund.dashboard-answer" } });
    spy.mockRestore();
  });

  it("refuses to pick one slice when two of the same amount are unmarked", async () => {
    const op = {
      ...operation({
        idempotencyKey: "organiser_child_refund_mod_1",
        amountCents: 8_000,
        allocationPlan: [
          { paymentTransactionId: "txn-1", amountCents: 4_000 },
          { paymentTransactionId: "txn-1", amountCents: 4_000 },
        ],
      }),
      paymentId: "pay-1",
    };
    const { tx } = txFor([op], [question()]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 8_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    spy.mockRestore();
  });

  it("undo of a re-armed row puts the hold back through the one terminal-failure transition", async () => {
    const op = {
      ...operation({ status: "PENDING", attempts: 0, idempotencyKey: "organiser_child_refund_mod_1" }),
      paymentId: "pay-1",
      nextRetryAt: null,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, updates, created } = txFor([op], [prior]);
    tx.paymentRecoveryOperation.findUnique = vi.fn(async () => op);
    (tx as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(async () => 1);
    const spy = withTransaction(tx);
    await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" });
    const failed = updates.find((update) => JSON.stringify(update).includes("\"FAILED\""));
    expect(failed).toMatchObject({ data: { status: "FAILED", nextRetryAt: null } });
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash", answered: false, source: "undo" });
    spy.mockRestore();
  });
});

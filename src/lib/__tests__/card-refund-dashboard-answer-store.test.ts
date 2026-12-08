// INV-PAY-176: the writer marks the one unmarked slice a dashboard refund
// adopts, and asks when two debts could be it. A slice already marked with
// another refund is not a second candidate.
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { dashboardAnswerDelegate } from "@/lib/card-refund-dashboard-answer-release";
import {
  applyDashboardRefundAnswers,
  dashboardRefundChoicesByOperation,
  liveAnsweredRefundId,
  markSlice,
  settleListedDashboardRefunds,
  sliceResendsAFailure,
  withListedDashboardRefunds,
} from "@/lib/card-refund-dashboard-answer-store";
import { cardRefundFailuresAnsweredBy } from "@/lib/open-card-refund-owed";
import { prisma } from "@/lib/prisma";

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
  const findMany = vi.fn(async (args?: { where?: { paymentIntentId?: string } }) => (args?.where?.paymentIntentId ? [] : rows));
  const findUnique = vi.fn(
    async (): Promise<(ReturnType<typeof operation> & { paymentId?: string; paymentIntentId?: string | null; nextRetryAt?: Date | null }) | null> =>
      rows[0] ?? null,
  );
  const chargeFindUnique = vi.fn(async (): Promise<{ stripePaymentIntentId: string | null } | null> => null);
  const refundFindUnique = vi.fn(async () => ({ paymentId: "pay-1", stripeCreatedAt: new Date(CREATED * 1000) as Date | null }));
  const paymentFindUnique = vi.fn(async (): Promise<{ bookingId: string } | null> => ({ bookingId: "booking-1" }));
  const tx = {
    paymentRecoveryOperation: {
      findMany,
      findUnique,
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
    payment: { findUnique: paymentFindUnique },
    paymentRefund: { findUnique: refundFindUnique },
    paymentTransaction: { findUnique: chargeFindUnique },
    auditLog: {
      create: vi.fn(async (args: unknown) => {
        audits.push(args);
        return {};
      }),
    },
    $executeRaw: vi.fn(async () => 1),
  };
  return { tx, created, updates, audits, findMany, findUnique, chargeFindUnique, refundFindUnique };
}

describe("applyDashboardRefundAnswers", () => {
  it("marks the one matching slice and leaves an exhausted row for Nothing left owed (INV-PAY-149)", async () => {
    const { tx, created, updates, audits } = txFor([operation()]);
    const result = await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.plans.get("op-1")).toMatchObject([{ madeRefundId: "re_dash" }]);
    expect(result.holdingByOperation.size).toBe(0);
    expect(updates[0]).toEqual({
      where: expect.objectContaining({ id: "op-1", status: "FAILED", attempts: 5 }),
      data: { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] },
    });
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash", answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 });
    expect(audits).toHaveLength(1);
  });

  it("asks, and does not mark, the row the runner is sending, so the hold still stops that send", async () => {
    const { tx, updates, created } = txFor([operation()]);
    const result = await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
      inFlightOperationId: "op-1",
    });
    expect(updates).toHaveLength(0);
    expect(result.holdingByOperation.get("op-1")).toEqual(["re_dash"]);
    expect(created[0]).toMatchObject({ answered: false, stripeRefundId: "re_dash" });
  });

  it("asks, and does not mark, a row another worker's claim holds, when the webhook reads the listing", async () => {
    const { tx, updates, created } = txFor([operation({ status: "PROCESSING", attempts: 2, processingStartedAt: new Date(RAISED.getTime() + 60_000) })]);
    const result = await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(updates).toHaveLength(0);
    expect(result.adoptedByOperation.size).toBe(0);
    expect(result.holdingByOperation.get("op-1")).toEqual(["re_dash"]);
    expect(created[0]).toMatchObject({ answered: false, stripeRefundId: "re_dash" });
  });

  it("does not mark a failed-later re-send, so the failed refund's note does not cover the dashboard refund", async () => {
    const { tx, updates, created } = txFor([operation({ idempotencyKey: "card_refund_failed_later_re_failed" })]);
    const result = await applyDashboardRefundAnswers(tx, {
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
    const result = await applyDashboardRefundAnswers(tx, {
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
    const result = await applyDashboardRefundAnswers(tx, {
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
    const result = await applyDashboardRefundAnswers(tx, {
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
    const result = await applyDashboardRefundAnswers(tx, {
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
    const { tx, created, updates, findMany, chargeFindUnique } = txFor([]);
    findMany.mockImplementation(async (args) => (args?.where?.paymentIntentId ? [child] : []));
    chargeFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_group" });
    const result = await applyDashboardRefundAnswers(tx, {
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
    const { tx, created, findMany, chargeFindUnique } = txFor([]);
    findMany.mockImplementation(async (args) => (args?.where?.paymentIntentId ? [child] : []));
    chargeFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_group" });
    const result = await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.adoptedByOperation.size).toBe(0);
    expect(created).toHaveLength(0);
  });

  it("does nothing when the client has no answer table", async () => {
    const tx = { paymentRecoveryOperation: { findMany: vi.fn(), updateMany: vi.fn() } };
    const result = await applyDashboardRefundAnswers(tx, {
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

  it("shows an answer, a paid-none, and a question that lives on the charge's intent", async () => {
    const answered = {
      id: "ans-yes",
      stripeRefundId: "re_yes",
      amountCents: 1_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    };
    const paysNone = {
      id: "ans-none",
      stripeRefundId: "re_none",
      amountCents: 500,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const onCharge = {
      id: "ans-charge",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: false,
      paymentId: "pay-charge",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const findAnswers = vi.spyOn(prisma.cardRefundDashboardAnswer, "findMany").mockImplementation((async (args?: { where?: { paymentTransactionId?: unknown } }) =>
      args?.where?.paymentTransactionId ? [onCharge, answered] : [answered, paysNone]) as never);
    const findRefunds = vi.spyOn(prisma.paymentRefund, "findMany").mockResolvedValue([] as never);
    const findOps = vi.spyOn(prisma.paymentRecoveryOperation, "findMany").mockResolvedValue([{ id: "op-child", paymentIntentId: "pi_group" }] as never);
    const findCharges = vi.spyOn(prisma.paymentTransaction, "findMany").mockResolvedValue([{ id: "txn-1", stripePaymentIntentId: "pi_group" }] as never);
    try {
      expect(await dashboardRefundChoicesByOperation([])).toEqual(new Map());
      const choices = await dashboardRefundChoicesByOperation([
        { operationId: "op-1", paymentId: "pay-1", raisedAtMs: RAISED.getTime() },
        { operationId: "op-child", paymentId: "pay-joiner", raisedAtMs: RAISED.getTime() },
      ]);
      expect(choices.get("op-1")).toEqual([
        { stripeRefundId: "re_yes", amountCents: 1_000, state: "answered" },
        { stripeRefundId: "re_none", amountCents: 500, state: "pays-none" },
      ]);
      expect(choices.get("op-child")).toEqual([{ stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }]);
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
      findOps.mockRestore();
      findCharges.mockRestore();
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
    const { tx, updates, audits, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await answerDashboardRefund({
      operationId: "op-1",
      stripeRefundId: "re_dash",
      actingMemberId: "member-1",
      expectedOwedCents: 4_000,
      paysNone: false,
    });
    expect(updates[0]).toEqual({
      where: expect.objectContaining({ id: "op-1" }),
      data: { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] },
    });
    expect(audits[0]).toMatchObject({ data: { action: "booking-payment.card-refund.dashboard-answer", actorMemberId: "member-1" } });
    // lock(1) first, then the Payment row (INV-LOCK-002).
    const locks = (tx.$executeRaw as unknown as { mock: { calls: Array<[TemplateStringsArray]> } }).mock.calls.map((call) => call[0].join("?"));
    expect(locks[0]).toContain("pg_advisory_xact_lock(1)");
    expect(locks[1]).toContain('FROM "Payment"');
    spy.mockRestore();
  });

  it("refuses to name a debt when the refund has no Stripe time", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const { tx, updates, findUnique, refundFindUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    refundFindUnique.mockResolvedValue({ paymentId: "pay-1", stripeCreatedAt: null });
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
    const { tx, updates, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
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

  it("refuses a slice that re-sends a refund Stripe failed, the same check as the automatic match, so the dashboard refund's note stays whole", async () => {
    const op = {
      ...operation({
        idempotencyKey: "organiser_child_refund_mod_1",
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, failedRefundIds: ["re_failed"] }],
      }),
      paymentId: "pay-1",
    };
    const { tx, updates, created, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 4_000, paysNone: false }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("re-sends a refund Stripe failed") });
    expect(updates).toHaveLength(0);
    expect(created).toHaveLength(0);
    spy.mockRestore();
    // Xero: with the slice unmarked, the dashboard refund answers no failure, so
    // its credit note is the full 4,000 and the failed refund's note is not
    // spent on it. Marked, it would answer re_failed and be netted against it.
    expect(sliceResendsAFailure(op, op.allocationPlan, 0)).toBe(true);
    expect(cardRefundFailuresAnsweredBy([op], "re_dash")).toEqual([]);
    const marked = { ...op, allocationPlan: [{ ...op.allocationPlan[0], madeRefundId: "re_dash" }] };
    expect(cardRefundFailuresAnsweredBy([marked], "re_dash")).toEqual(["re_failed"]);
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
    const { tx, updates, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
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
    const { tx, updates, audits, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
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
    const { tx, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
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
    const { tx, updates, created, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" });
    const failed = updates.find((update) => JSON.stringify(update).includes("\"FAILED\""));
    expect(failed).toMatchObject({ data: { status: "FAILED", nextRetryAt: null } });
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash", answered: false, source: "undo" });
    const locks = (tx.$executeRaw as unknown as { mock: { calls: Array<[TemplateStringsArray]> } }).mock.calls.map((call) => call[0].join("?"));
    expect(locks.slice(0, 2)).toEqual([expect.stringContaining("pg_advisory_xact_lock(1)"), expect.stringContaining('FROM "Payment"')]);
    spy.mockRestore();
  });

  it("names a per-joiner debt when the charge's intent is that joiner's", async () => {
    const op = {
      ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }),
      paymentId: "pay-joiner",
      paymentIntentId: "pi_group",
    };
    const { tx, updates, findUnique, chargeFindUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    chargeFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_group" });
    const spy = withTransaction(tx);
    await answerDashboardRefund({
      operationId: "op-1",
      stripeRefundId: "re_dash",
      actingMemberId: "member-1",
      expectedOwedCents: 4_000,
      paysNone: false,
    });
    expect(updates[0]).toMatchObject({ data: { allocationPlan: [{ madeRefundId: "re_dash" }] } });
    expect(JSON.stringify(updates[0])).not.toContain("SUCCEEDED");
    spy.mockRestore();
  });

  it("refuses a per-joiner debt whose intent is a different charge", async () => {
    const op = {
      ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }),
      paymentId: "pay-joiner",
      paymentIntentId: "pi_other",
    };
    const { tx, updates, findUnique, chargeFindUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    chargeFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_group" });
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

  it("refuses while the row is being sent, once it is closed, and when the amount owed has changed", async () => {
    const base = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    for (const [op, owed] of [
      [{ ...base, status: "PROCESSING" }, 4_000],
      [{ ...base, status: "SUCCEEDED" }, 4_000],
      [base, 1],
    ] as const) {
      const { tx, findUnique } = txFor([op], [question()]);
      findUnique.mockResolvedValue(op);
      const spy = withTransaction(tx);
      await expect(
        answerDashboardRefund({
          operationId: "op-1",
          stripeRefundId: "re_dash",
          actingMemberId: "member-1",
          expectedOwedCents: owed,
          paysNone: false,
        }),
      ).rejects.toMatchObject({ status: 409 });
      spy.mockRestore();
    }
  });

  it("refuses when there is no open question, or the refund already has an answer", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const missing = txFor([op], []);
    missing.findUnique.mockResolvedValue(op);
    const missingSpy = withTransaction(missing.tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 4_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    missingSpy.mockRestore();

    const answered = txFor([op], [{ ...question(), answered: true }]);
    answered.findUnique.mockResolvedValue(op);
    const answeredSpy = withTransaction(answered.tx);
    await expect(
      answerDashboardRefund({
        operationId: "op-1",
        stripeRefundId: "re_dash",
        actingMemberId: "member-1",
        expectedOwedCents: 4_000,
        paysNone: false,
      }),
    ).rejects.toMatchObject({ status: 409 });
    answeredSpy.mockRestore();
  });

  it("refuses an ordinary debt when its payment is gone", async () => {
    const op = { ...operation(), paymentId: "pay-1" };
    const { tx, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    tx.payment.findUnique.mockResolvedValue(null);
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
    spy.mockRestore();
  });

  it("refuses when the question was answered by someone else between the read and the write", async () => {
    const op = { ...operation({ idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
    const { tx, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    tx.cardRefundDashboardAnswer.updateMany.mockResolvedValue({ count: 0 });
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
    spy.mockRestore();
  });

  it("refuses an undo of a different debt, of a row being sent, and of a closed row", async () => {
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-other", sliceIndex: 0 };
    const other = txFor([operation()], [prior]);
    other.findUnique.mockResolvedValue({ ...operation(), paymentId: "pay-1" });
    const otherSpy = withTransaction(other.tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    otherSpy.mockRestore();

    for (const status of ["PROCESSING", "SUCCEEDED"] as const) {
      const op = { ...operation({ status, idempotencyKey: "organiser_child_refund_mod_1" }), paymentId: "pay-1" };
      const named = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
      const { tx, findUnique } = txFor([op], [named]);
      findUnique.mockResolvedValue(op);
      const spy = withTransaction(tx);
      await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" })).rejects.toMatchObject({
        status: 409,
      });
      spy.mockRestore();
    }
  });

  it("refuses an undo when the answer or the transaction has no table, or the answer is already gone", async () => {
    const bare = withTransaction({ $executeRaw: vi.fn(async () => 1) });
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    bare.mockRestore();

    const { tx } = txFor([operation()], []);
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    spy.mockRestore();
  });

  it("refuses an undo when the plan clear loses the claim", async () => {
    const op = {
      ...operation({ status: "FAILED", idempotencyKey: "organiser_child_refund_mod_1" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    tx.paymentRecoveryOperation.updateMany.mockResolvedValueOnce({ count: 0 });
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    spy.mockRestore();
  });

  it("undoes the answer without an audit when the booking is already gone", async () => {
    const op = {
      ...operation({ status: "FAILED", bookingId: undefined, idempotencyKey: "organiser_child_refund_mod_1" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_other" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, created, audits, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    tx.payment.findUnique.mockResolvedValue(null);
    const spy = withTransaction(tx);
    await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1" });
    expect(created[0]).toMatchObject({ answered: false, source: "undo" });
    expect(audits).toHaveLength(0);
    spy.mockRestore();
  });
});

describe("a refused dashboard refund", () => {
  it("clears only that refund's mark and drops the answer, leaving another refund's mark", async () => {
    const op = operation({
      allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" },
        { paymentTransactionId: "txn-1", amountCents: 1_000, madeRefundId: "re_other" },
      ],
    });
    const answer = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    };
    const { tx, updates } = txFor([op], [answer]);
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [{ ...refund(), status: "failed" }],
    });
    const cleared = updates.find((update) => JSON.stringify(update).includes("allocationPlan")) as {
      data: { allocationPlan: Array<{ madeRefundId?: string }> };
    };
    expect(cleared.data.allocationPlan.map((slice) => slice.madeRefundId ?? null)).toEqual([null, "re_other"]);
  });

  it("does not clear the mark when another row already owes that refund's failure (blue-green drain)", async () => {
    const op = operation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] });
    const ownRow = operation({ id: "op-own", status: "PENDING", attempts: 0, idempotencyKey: "card_refund_failed_later_re_dash" });
    const answer = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    };
    const { tx, updates, findUnique } = txFor([op, ownRow], [answer]);
    findUnique.mockResolvedValue({ ...op, paymentId: "pay-1" });
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [{ ...refund(), status: "canceled" }],
    });
    expect(updates.some((update) => JSON.stringify(update).includes("allocationPlan"))).toBe(false);
    expect(tx.cardRefundDashboardAnswer.updateMany).toHaveBeenCalledWith({ where: { id: "ans-1", undoneAt: null }, data: { undoneAt: expect.any(Date) } });
  });

  it("does not audit a refused answer when the payment's booking is gone", async () => {
    const answer = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const { tx, audits } = txFor([], [answer]);
    tx.payment.findUnique.mockResolvedValue(null);
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [{ ...refund(), status: "failed" }],
    });
    expect(audits).toHaveLength(0);
  });

  it("does not clear a mark while the row is being sent", async () => {
    const op = operation({
      status: "PROCESSING",
      attempts: 1,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    });
    const answer = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    };
    const { tx, updates } = txFor([op], [answer]);
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [{ ...refund(), status: "failed" }],
    });
    expect(updates.some((update) => JSON.stringify(update).includes("allocationPlan"))).toBe(false);
  });
});

describe("what a listing does not guess", () => {
  it("counts a repeated refund id once and skips a refund with no amount", async () => {
    const { tx, created } = txFor([operation()]);
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund(), refund(), { id: "re_bad", status: "succeeded", created: CREATED, metadata: {} }],
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash" });
  });

  it("does not record an app refund, a refund already answered, or a question already stored", async () => {
    const stored = {
      id: "ans-kept",
      stripeRefundId: "re_kept",
      amountCents: 4_000,
      answered: true,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: "op-1",
      sliceIndex: 0,
    };
    const open = { ...stored, id: "ans-open", stripeRefundId: "re_open", answered: false, paymentRecoveryOperationId: null, sliceIndex: null };
    const { tx, created } = txFor(
      [operation(), operation({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2" })],
      [stored, open],
    );
    await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [
        { ...refund("re_app"), metadata: { reason: "cancellation" } },
        refund("re_kept"),
        refund("re_open"),
      ],
    });
    expect(created).toHaveLength(0);
  });

  it("throws when the plan claim loses, and keeps going when the answer row was already inserted", async () => {
    const lost = txFor([operation()]);
    lost.tx.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      applyDashboardRefundAnswers(lost.tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] }),
    ).rejects.toThrow(/lost the plan claim/);

    const collision = txFor([operation()]);
    collision.tx.cardRefundDashboardAnswer.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    await expect(
      applyDashboardRefundAnswers(collision.tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] }),
    ).resolves.toMatchObject({ adoptedByOperation: new Map([["op-1", [{ refundId: "re_dash", sliceIndex: 0 }]]]) });

    const down = txFor([operation()]);
    down.tx.cardRefundDashboardAnswer.create.mockRejectedValue(new Error("db down"));
    await expect(
      applyDashboardRefundAnswers(down.tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] }),
    ).rejects.toThrow("db down");
  });

  it("records the answer and skips the audit when the booking is gone", async () => {
    const op = operation({ bookingId: undefined });
    const { tx, created, audits } = txFor([op]);
    tx.payment.findUnique.mockResolvedValue(null);
    await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] });
    expect(created).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it("does not adopt a closed or a group child returned beside the exhausted joiner", async () => {
    const child = operation({
      id: "op-child",
      idempotencyKey: "organiser_child_refund_mod_1",
      allocationPlan: [{ paymentTransactionId: "organiser_child_refund_mod_1", amountCents: 4_000 }],
    });
    const closed = operation({
      id: "op-closed",
      status: "SUCCEEDED",
      idempotencyKey: "organiser_child_refund_mod_2",
      allocationPlan: [{ paymentTransactionId: "organiser_child_refund_mod_2", amountCents: 4_000 }],
    });
    const group = operation({
      id: "op-group",
      idempotencyKey: "group_settlement_refund_recovery_set-1",
      allocationPlan: [{ paymentTransactionId: "group_settlement_refund_recovery_set-1", amountCents: 4_000 }],
    });
    const { tx, findMany, chargeFindUnique, created } = txFor([child]);
    findMany.mockImplementation(async (args) => (args?.where?.paymentIntentId ? [child, closed, group] : [child]));
    chargeFindUnique.mockResolvedValue({ stripePaymentIntentId: "pi_group" });
    const result = await applyDashboardRefundAnswers(tx, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      refunds: [refund()],
    });
    expect(result.adoptedByOperation.has("op-closed")).toBe(false);
    expect(result.adoptedByOperation.has("op-group")).toBe(false);
    expect(created[0]).toMatchObject({ paymentRecoveryOperationId: "op-child" });
  });
});

describe("marks and listed answers", () => {
  it("will not mark a missing slice or a slice another refund already marked", () => {
    const slice = { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_other" };
    expect(markSlice([slice], 1, "re_dash")).toBeNull();
    expect(markSlice([slice], 0, "re_dash")).toBeNull();
    expect(markSlice([slice], 0, "re_other")).toEqual([slice]);
  });

  it("reads the refund a live answer named, and nothing when the table or the row is absent", async () => {
    const table = {
      findMany: vi.fn(async () => [{ stripeRefundId: "re_dash" }]),
      create: vi.fn(),
      updateMany: vi.fn(),
    };
    expect(await liveAnsweredRefundId({ cardRefundDashboardAnswer: table }, "op-1")).toBe("re_dash");
    table.findMany.mockResolvedValue([]);
    expect(await liveAnsweredRefundId({ cardRefundDashboardAnswer: table }, "op-1")).toBeNull();
    expect(await liveAnsweredRefundId({}, "op-1")).toBeNull();
    expect(dashboardAnswerDelegate({ cardRefundDashboardAnswer: {} })).toBeNull();
  });

  it("settles inside the payment-row transaction", async () => {
    const { tx, created } = txFor([operation()]);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (client: object) => Promise<unknown>) => fn(tx)) as never);
    try {
      const settled = await settleListedDashboardRefunds({
        paymentId: "pay-1",
        paymentTransactionId: "txn-1",
        refunds: [refund()],
      });
      expect(settled?.adoptedByOperation.get("op-1")).toEqual([{ refundId: "re_dash", sliceIndex: 0 }]);
      expect(created[0]).toMatchObject({ answered: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("attaches a debt's dashboard choices and leaves a debt with none unchanged", async () => {
    const ask = {
      id: "ans-1",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: false,
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const findAnswers = vi.spyOn(prisma.cardRefundDashboardAnswer, "findMany").mockImplementation((async (args?: { where?: { paymentId?: { in?: string[] } } }) =>
      args?.where?.paymentId?.in?.includes("pay-1") ? [ask] : []) as never);
    const findRefunds = vi.spyOn(prisma.paymentRefund, "findMany").mockResolvedValue([] as never);
    const findOps = vi.spyOn(prisma.paymentRecoveryOperation, "findMany").mockResolvedValue([] as never);
    try {
      const rows = await withListedDashboardRefunds(
        [
          { id: "op-1", paymentId: "pay-1", createdAt: RAISED },
          { id: "op-none", paymentId: "pay-none", createdAt: RAISED },
        ],
        [
          { operationId: "op-1", label: "owed" },
          { operationId: "op-none", label: "clear" },
        ],
      );
      expect(rows[0]).toEqual({
        operationId: "op-1",
        label: "owed",
        dashboardRefunds: [{ stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }],
      });
      expect(rows[1]).toEqual({ operationId: "op-none", label: "clear" });
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
      findOps.mockRestore();
    }
  });
});

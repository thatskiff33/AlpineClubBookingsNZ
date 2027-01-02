// INV-PAY-176: the writer marks the one unmarked slice a dashboard refund
// adopts, and asks when two debts could be it. A slice already marked with
// another refund is not a second candidate.
import { afterEach, describe, expect, it, vi } from "vitest";

const sendMatched = vi.hoisted(() => vi.fn<(ids: readonly string[]) => Promise<void>>(async () => undefined));
vi.mock("@/lib/dashboard-refund-match-alert", async (original) => ({
  ...((await original()) as typeof import("@/lib/dashboard-refund-match-alert")),
  sendDashboardRefundMatchedAlerts: sendMatched,
}));

import { CLOSED_MATCH_NOT_UNDOABLE, MATCH_NOTHING_LEFT } from "@/lib/card-refund-closed-match-undo";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { dashboardAnswerDelegate } from "@/lib/card-refund-dashboard-answer-release";
import {
  applyDashboardRefundAnswers,
  dashboardRefundChoicesByOperation,
  debtView,
  liveAnsweredRefundIds,
  settleListedDashboardRefunds,
  sliceResendsAFailure,
  withListedDashboardRefunds,
} from "@/lib/card-refund-dashboard-answer-store";
import { markSlice } from "@/lib/card-refund-plan-write";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { dashboardRefundRefusedAdvice } from "@/lib/dashboard-refund-match-note";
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
  const owed: unknown[] = [];
  const findMany = vi.fn(async () => rows);
  const findUnique = vi.fn(
    async (): Promise<(ReturnType<typeof operation> & { paymentId?: string; nextRetryAt?: Date | null }) | null> =>
      rows[0] ?? null,
  );
  const refundFindUnique = vi.fn(async () => ({ paymentId: "pay-1", stripeCreatedAt: new Date(CREATED * 1000) as Date | null }));
  const refundFindMany = vi.fn(async (): Promise<Array<{ stripeRefundId: string; status: string }>> => []);
  const recorded = { stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 4_000, status: "succeeded", createdAt: new Date(CREATED * 1000), stripeCreatedAt: new Date(CREATED * 1000) as Date | null };
  const paymentFindUnique = vi.fn(async (): Promise<{ bookingId: string | null; recoveryOperations: unknown[]; refunds: unknown[]; dashboardRefundAnswers: unknown[] } | null> => ({ bookingId: "booking-1", recoveryOperations: rows, refunds: [recorded], dashboardRefundAnswers: answers }));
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
        return { id: `ans-${created.length}` };
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
      count: vi.fn(async () => 0),
    },
    payment: { findUnique: paymentFindUnique, findUniqueOrThrow: paymentFindUnique },
    // No bank close and no cancellation stand beside the debts (`readDebtsTakenTogether`).
    manualRefundTask: { findMany: vi.fn(async () => []) },
    bookingEvent: { findFirst: vi.fn(async () => null) },
    // A booking with no journal: what the journal records is card-refund-dashboard-answer-journal.realdb.test.ts.
    memberMoneyEvent: { findUnique: vi.fn(async () => null) },
    paymentRefund: { findUnique: refundFindUnique, findMany: refundFindMany },
    paymentTransaction: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    auditLog: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async (args: unknown) => {
        audits.push(args);
        return {};
      }),
    },
    alertCooldown: {
      create: vi.fn(async (args: { data: unknown }) => {
        owed.push(args.data);
        return {};
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    // No migration history: every refund counts as new.
    $queryRaw: vi.fn(async () => [{ present: false }]),
  };
  return { tx, created, updates, audits, owed, findMany, findUnique, recorded };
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

  // #5535 review (K3): the Undo's own look at Stripe leaves out a refund the app has not recorded.
  it("MUTATION: asks, and does not mark, while another of its amount was left out of the listing", async () => {
    const settle = async (askOnlyCents: ReadonlySet<number>) => {
      const { tx, updates, created } = txFor([operation()]);
      await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()], askOnlyCents });
      return { marked: updates.length, answered: (created[0] as { answered: boolean }).answered };
    };
    expect(await settle(new Set([4_000]))).toEqual({ marked: 0, answered: false });
    expect(await settle(new Set([3_999]))).toEqual({ marked: 1, answered: true });
  });

  it("MUTATION: asks, and does not mark, where a row raised for a person could take the refund as all its debts in one sum (ALP-1203)", async () => {
    const slices = [1_500, 2_500].map((amountCents) => ({ paymentTransactionId: "txn-1", amountCents }));
    const beside = async (idempotencyKey: string) => {
      const { tx, updates, created } = txFor([operation(), operation({ id: "op-2", idempotencyKey, allocationPlan: slices })]);
      await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] });
      return { marked: updates.length, answered: (created[0] as { answered: boolean }).answered };
    };
    expect(await beside("card_refund_still_owed_op-0")).toEqual({ marked: 0, answered: false });
    expect(await beside("payment_recovery_modification_refund_mod-2")).toEqual({ marked: 1, answered: true });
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

  // ALP-1347: the refund was saved while its match failed, and a bank payment then closed the card refund that counted it.
  it("MUTATION: asks, and does not mark, where closed card refunds counted every cent of the refund; the debts are read only for a match", async () => {
    const closed = (over: object = {}) => operation({ id: "op-closed", status: "SUCCEEDED", idempotencyKey: "payment_recovery_modification_refund_mod-2", amountCents: 9_000, succeededAt: new Date((CREATED + 60) * 1000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, countedAtClose: "re_dash", ...over }, { paymentTransactionId: "txn-1", amountCents: 5_000 }] });
    const beside = async (row: ReturnType<typeof operation>, listed = refund()) => {
      const { tx, updates, created, findMany } = txFor([operation()]);
      findMany.mockImplementation((async (args?: { where?: { status?: unknown } }) => (args?.where?.status ? [operation()] : [operation(), row])) as never);
      tx.payment.findUnique.mockResolvedValue({ bookingId: "booking-1", recoveryOperations: [operation({ succeededAt: null }), row], refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 4_000, status: "succeeded", createdAt: new Date(CREATED * 1000), stripeCreatedAt: new Date(CREATED * 1000) }], dashboardRefundAnswers: [] });
      tx.manualRefundTask.findMany.mockResolvedValue([{ createdAt: new Date((CREATED + 60) * 1000), amountCents: 5_000, raisedAmountCents: 5_000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-closed", { xeroRefundNote: "now" }) }] as never);
      const result = await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [listed] });
      return { marked: updates.length, answered: (created[0] as { answered: boolean } | undefined)?.answered, holds: result.holdingByOperation.get("op-1"), read: tx.bookingEvent.findFirst.mock.calls.length };
    };
    expect(await beside(closed())).toEqual({ marked: 0, answered: false, holds: ["re_dash"], read: 1 });
    // The bank paid that part after all: nothing closed is short without the refund.
    expect(await beside(closed({ owedAgain: true }))).toEqual({ marked: 1, answered: true, holds: undefined, read: 1 });
    // No card refund here is of this amount.
    expect(await beside(closed(), { ...refund(), amount: 3_000 })).toMatchObject({ marked: 0, answered: false, read: 0 });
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

  it("leaves a refund a closed row is marked with alone: no mark, no question and no hold on the open debt (#5535)", async () => {
    const { tx, created, updates } = txFor([operation(), operation({ id: "op-closed", status: "SUCCEEDED", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] })]);
    const result = await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] });
    expect([updates, created, result.adoptedByOperation.size, result.holdingByOperation.size]).toEqual([[], [], 0, 0]);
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

/** A dead row as the list hands it to `dashboardRefundChoicesByOperation`. */
const choiceRow = (operationId: string, paymentId: string, createdAt: Date, over: Record<string, unknown> = {}) => {
  const row = operation({ id: operationId, createdAt, ...over });
  return { operationId, paymentId, debt: debtView(row) };
};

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
        choiceRow("op-early", "pay-1", RAISED),
        choiceRow("op-late", "pay-1", new Date((CREATED + 120) * 1000)),
      ]);
      expect(choices.get("op-early")).toEqual([{ answerId: "ans-1", stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }]);
      expect(choices.has("op-late")).toBe(false);
      // #5535: the row an Undo of this refund raised is newer than it, and is still offered it.
      const again = await dashboardRefundChoicesByOperation([
        choiceRow("op-again", "pay-1", new Date((CREATED + 120) * 1000), { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, undoneRefundId: "re_dash", owedSince: RAISED.toISOString() }] }),
      ]);
      expect(again.get("op-again")).toEqual([{ answerId: "ans-1", stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }]);
      findRefunds.mockResolvedValue([{ stripeRefundId: "re_dash", stripeCreatedAt: null }] as never);
      const withoutTime = await dashboardRefundChoicesByOperation([
        choiceRow("op-early", "pay-1", RAISED),
        choiceRow("op-late", "pay-1", new Date((CREATED + 120) * 1000)),
      ]);
      expect(withoutTime.get("op-early")?.[0]?.state).toBe("ask");
      expect(withoutTime.get("op-late")?.[0]?.state).toBe("ask");
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
      findOps.mockRestore();
    }
  });

  it("shows an answer, a paid-none, and only this payment's questions", async () => {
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
    const elsewhere = {
      id: "ans-elsewhere",
      stripeRefundId: "re_dash",
      amountCents: 4_000,
      answered: false,
      paymentId: "pay-other",
      paymentTransactionId: "txn-other",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
    const findAnswers = vi.spyOn(prisma.cardRefundDashboardAnswer, "findMany").mockResolvedValue([answered, paysNone, elsewhere] as never);
    const findRefunds = vi.spyOn(prisma.paymentRefund, "findMany").mockResolvedValue([] as never);
    try {
      expect(await dashboardRefundChoicesByOperation([])).toEqual(new Map());
      const choices = await dashboardRefundChoicesByOperation([
        choiceRow("op-1", "pay-1", RAISED),
        choiceRow("op-joiner", "pay-joiner", RAISED),
      ]);
      expect(choices.get("op-1")).toEqual([
        { answerId: "ans-yes", stripeRefundId: "re_yes", amountCents: 1_000, state: "answered" },
        { answerId: "ans-none", stripeRefundId: "re_none", amountCents: 500, state: "pays-none" },
      ]);
      // A question on another payment (an organiser's card) is never offered
      // on a joiner's row: organiser-card refunds are not matched here.
      expect(choices.has("op-joiner")).toBe(false);
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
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
      source: "automatic",
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      paymentRecoveryOperationId: null,
      sliceIndex: null,
    };
  }

  /** The door names the payment and lists its charges before the transaction; Stripe's own reads are the real-PostgreSQL suites'. */
  function withTransaction(tx: object) {
    vi.spyOn(prisma.paymentRecoveryOperation, "findUnique").mockResolvedValue({ paymentId: "pay-1", payment: { recoveryOperations: [] } } as never);
    vi.spyOn(prisma.paymentTransaction, "findMany").mockResolvedValue([] as never);
    return vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (client: object) => Promise<unknown>) => fn(tx)) as never);
  }

  it("marks the one slice of the debt they name, and does not send the card again", async () => {
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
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
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
    const { tx, updates, findUnique, recorded } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    recorded.stripeCreatedAt = null;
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
        idempotencyKey: "group_settlement_refund_recovery_set-1",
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
        idempotencyKey: "group_settlement_refund_recovery_set-1",
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, failedRefundIds: ["re_failed"] }],
      }),
      paymentId: "pay-1",
    };
    const { tx, updates, created, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await expect(
      answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 4_000, paysNone: false }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/re-sends a refund Stripe failed.* If the dashboard refund paid this debt, do not pay that amount again: tell whoever looks after the site, who can say what is still owed\. Otherwise record that it paid none of them\.$/) });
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

  it("refuses to name a debt when another row, closed too, is marked with the refund, and still records that it paid none (#5535)", async () => {
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
    const { tx, updates, audits, findUnique } = txFor([op, operation({ id: "op-closed", status: "SUCCEEDED", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] })], [question()]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    const answer = (paysNone: boolean) => answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 4_000, paysNone });
    await expect(answer(false)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already paid another card refund on this payment") });
    expect([updates, audits]).toEqual([[], []]);
    await answer(true);
    expect([updates.length, audits.length]).toEqual([0, 1]);
    spy.mockRestore();
  });

  it("records that the refund paid none of these debts, and leaves the row open", async () => {
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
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

  // $40.00 owed and one $40.00 refund counting on it by its amount: said to pay nothing, an emptied payment would list no debt.
  it("MUTATION: refuses that the refund paid none where no list would then show the debt it counts on, and names the way on (INV-PAY-176)", async () => {
    const op = { ...operation(), paymentId: "pay-1" };
    const paid = (amountCents: number) => ({
      bookingId: "booking-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents, refundedAmountCents: 4_000, additionalAmountCents: 0,
      additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
      booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
      recoveryOperations: [{ ...op, succeededAt: null }], dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: false, source: "automatic", paymentRecoveryOperationId: null }],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 4_000, status: "succeeded", createdAt: new Date(CREATED * 1000), stripeCreatedAt: new Date(CREATED * 1000) }],
    });
    const paysNone = async (amountCents: number) => {
      const { tx, findUnique, updates, audits } = txFor([op], [question()]);
      findUnique.mockResolvedValue(op);
      tx.payment.findUnique.mockResolvedValue(paid(amountCents));
      const spy = withTransaction(tx);
      const refused = await answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 0, paysNone: true }).then(() => null, (error: Error) => error.message);
      spy.mockRestore();
      return { refused, wrote: updates.length + audits.length + tx.cardRefundDashboardAnswer.updateMany.mock.calls.length };
    };
    expect(await paysNone(4_000)).toEqual({ refused: `${MATCH_NOTHING_LEFT} ${dashboardRefundRefusedAdvice("re_dash")} Then close the card refund it counts on with Nothing left owed.`, wrote: 0 });
    expect((await paysNone(5_500)).refused).toBeNull(); // $15.00 left: listed at that
  });

  it("marks one of two equal slices on one charge, and leaves the other owed (INV-PAY-190)", async () => {
    const op = {
      ...operation({
        idempotencyKey: "group_settlement_refund_recovery_set-1",
        amountCents: 8_000,
        allocationPlan: [
          { paymentTransactionId: "txn-1", amountCents: 4_000 },
          { paymentTransactionId: "txn-1", amountCents: 4_000 },
        ],
      }),
      paymentId: "pay-1",
    };
    const { tx, updates, findUnique } = txFor([op], [question()]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 8_000, paysNone: false });
    expect(updates).toEqual([
      expect.objectContaining({
        data: { allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }, { paymentTransactionId: "txn-1", amountCents: 4_000 }], updatedAt: undefined },
      }),
    ]);
    spy.mockRestore();
  });

  it("undo of a re-armed row puts the hold back through the one terminal-failure transition", async () => {
    const op = {
      ...operation({ status: "PENDING", attempts: 0, idempotencyKey: "group_settlement_refund_recovery_set-1" }),
      paymentId: "pay-1",
      nextRetryAt: null,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, updates, created, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" });
    const failed = updates.find((update) => JSON.stringify(update).includes("\"FAILED\""));
    expect(failed).toMatchObject({ data: { status: "FAILED", nextRetryAt: null } });
    expect(created[0]).toMatchObject({ stripeRefundId: "re_dash", answered: false, source: "undo" });
    const locks = (tx.$executeRaw as unknown as { mock: { calls: Array<[TemplateStringsArray]> } }).mock.calls.map((call) => call[0].join("?"));
    expect(locks.slice(0, 2)).toEqual([expect.stringContaining("pg_advisory_xact_lock(1)"), expect.stringContaining('FROM "Payment"')]);
    spy.mockRestore();
  });

  it("refuses while the row is being sent, once it is closed, and when the amount owed has changed", async () => {
    const base = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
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
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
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
    const op = { ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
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

  it("refuses an undo of a different debt, of a row being sent, and of a closed row the refund does not show on", async () => {
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-other", sliceIndex: 0 };
    const other = txFor([operation()], [prior]);
    other.findUnique.mockResolvedValue({ ...operation(), paymentId: "pay-1" });
    const otherSpy = withTransaction(other.tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    otherSpy.mockRestore();

    for (const status of ["PROCESSING", "SUCCEEDED"] as const) {
      const op = { ...operation({ status, idempotencyKey: "group_settlement_refund_recovery_set-1" }), paymentId: "pay-1" };
      const named = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
      const { tx, findUnique, updates, created } = txFor([op], [named]);
      findUnique.mockResolvedValue(op);
      tx.payment.findUnique.mockResolvedValue({ bookingId: "booking-1", recoveryOperations: [op], dashboardRefundAnswers: [], refunds: [] } as never);
      const spy = withTransaction(tx);
      await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({
        status: 409,
      });
      expect([updates, created]).toEqual([[], []]);
      spy.mockRestore();
    }
  });

  // #5535: the match itself undone after the close is the real-PostgreSQL suites'.
  it("MUTATION: refuses to undo a 'paid none' answer on a closed row: it has no debt to owe again", async () => {
    const op = { ...operation({ status: "SUCCEEDED" }), paymentId: "pay-1" };
    const { tx, findUnique, updates } = txFor([op], [{ ...question(), answered: true }]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toThrow(CLOSED_MATCH_NOT_UNDOABLE);
    expect(updates).toHaveLength(0);
    spy.mockRestore();
  });

  it("refuses an undo when the answer or the transaction has no table, or the answer is already gone", async () => {
    const bare = withTransaction({ $executeRaw: vi.fn(async () => 1) });
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    bare.mockRestore();

    const { tx } = txFor([operation()], []);
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    spy.mockRestore();
  });

  it("MUTATION: refuses an undo of an answer that is not the one the officer's screen showed (#5535 review)", async () => {
    const op = {
      ...operation({ idempotencyKey: "group_settlement_refund_recovery_set-1" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const { tx, findUnique, updates, created } = txFor([op], [{ ...question(), id: "ans-later", answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 }]);
    findUnique.mockResolvedValue(op);
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({ status: 409 });
    expect([updates, created]).toEqual([[], []]);
    spy.mockRestore();
  });

  it("refuses an undo when the plan clear loses the claim", async () => {
    const op = {
      ...operation({ status: "FAILED", idempotencyKey: "group_settlement_refund_recovery_set-1" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    tx.paymentRecoveryOperation.updateMany.mockResolvedValueOnce({ count: 0 });
    const spy = withTransaction(tx);
    await expect(undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" })).rejects.toMatchObject({
      status: 409,
    });
    spy.mockRestore();
  });

  // #5535 review: the list offers no Undo where it is refused here (`openMatchUndoRefusal`).
  it("MUTATION: refuses to undo an open row's match where no list would then show its debt, and undoes it for anything less (INV-PAY-176)", async () => {
    const op = {
      ...operation({ status: "FAILED" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const paid = (amountCents: number, beside: object[]) => ({
      bookingId: "booking-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents, refundedAmountCents: 4_000, additionalAmountCents: 0,
      additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
      booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
      recoveryOperations: [{ ...op, succeededAt: null }, ...beside], dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: true, source: "automatic", paymentRecoveryOperationId: "op-1" }],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 4_000, status: "succeeded", createdAt: new Date(CREATED * 1000), stripeCreatedAt: new Date(CREATED * 1000) }],
    });
    const undo = async (amountCents: number, beside: object[] = []) => {
      const harness = txFor([op], [prior]);
      harness.findUnique.mockResolvedValue(op);
      harness.tx.payment.findUnique.mockResolvedValue(paid(amountCents, beside));
      const spy = withTransaction(harness.tx);
      const done = await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" }).then(() => null, (error: Error) => error.message);
      spy.mockRestore();
      return { done, wrote: harness.updates.length + harness.created.length };
    };
    const close = "Then, once the card refund is listed under Card refunds Stripe gave up on and reads nothing left owed, close it there with Nothing left owed. If it is never listed, tell whoever looks after the site.";
    expect(await undo(4_000)).toEqual({ done: `${MATCH_NOTHING_LEFT} ${dashboardRefundRefusedAdvice("re_dash")} ${close}`, wrote: 0 });
    // Two debts of one amount are what an officer is asked about, so a record of theirs is where saying what to pay matters most.
    const equal = { ...op, id: "op-2", succeededAt: null, idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000 }] };
    expect(await undo(4_000, [equal])).toEqual({ done: `${MATCH_NOTHING_LEFT} This booking has another $40.00 card refund. If Stripe refund re_dash was meant for that one, do not pay this one: the two need one more $40.00 payment between them. Check Stripe and the bank for it, not counting Stripe refund re_dash. If you find it, pay nothing and tell whoever looks after the site: the app may still list the other card refund as owed, or send it. If you don't, and the other card refund is listed under Card refunds Stripe gave up on as still owed, settle it from its row. If the row shows less than $40.00, or can't be settled there, pay nothing yet and tell whoever looks after the site. If it is not listed as still owed, pay nothing yet: the app may still be sending it, so tell whoever looks after the site. If Stripe refund re_dash was for something else altogether, check for a payment of this card refund, not counting Stripe refund re_dash or a payment of the other one. If there is one, pay nothing. If there is none, pay the member $40.00 another way, not in Stripe, and record it in your accounts, because the app will not record it. ${close}`, wrote: 0 });
    expect(await undo(5_500)).toEqual({ done: null, wrote: 2 }); // $15.00 left: listed at that
    expect(await undo(9_000)).toEqual({ done: null, wrote: 2 });
  });

  it("undoes the answer without an audit when the booking is already gone", async () => {
    const op = {
      ...operation({ status: "FAILED", bookingId: undefined, idempotencyKey: "group_settlement_refund_recovery_set-1" }),
      paymentId: "pay-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_other" }],
    };
    const prior = { ...question(), answered: true, paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
    const { tx, created, audits, findUnique } = txFor([op], [prior]);
    findUnique.mockResolvedValue(op);
    tx.payment.findUnique.mockResolvedValueOnce({ bookingId: "booking-1", recoveryOperations: [op], refunds: [], dashboardRefundAnswers: [] }).mockResolvedValue(null);
    const spy = withTransaction(tx);
    await undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" });
    expect(created[0]).toMatchObject({ answered: false, source: "undo" });
    expect(audits).toHaveLength(0);
    spy.mockRestore();
  });
});

describe("a refused dashboard refund", () => {
  it("MUTATION: a listing read before Stripe failed the refund matches nothing once the failure is recorded (#5535 review)", async () => {
    const { tx, created, updates, owed } = txFor([operation()]);
    tx.paymentRefund.findMany.mockResolvedValue([{ stripeRefundId: "re_dash", status: "failed" }]);
    const result = await applyDashboardRefundAnswers(tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] });
    expect(result.matchedAnswerIds).toEqual([]);
    expect([created, updates, owed]).toEqual([[], [], []]);
    expect(tx.paymentRefund.findMany).toHaveBeenCalledWith({ where: { stripeRefundId: { in: ["re_dash"] } }, select: { stripeRefundId: true, status: true } });
  });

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

  it("throws when the plan claim loses, or the answer row cannot be inserted", async () => {
    const lost = txFor([operation()]);
    lost.tx.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      applyDashboardRefundAnswers(lost.tx, { paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] }),
    ).rejects.toThrow(/lost the plan claim/);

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
    expect(await liveAnsweredRefundIds({ cardRefundDashboardAnswer: table }, "op-1")).toEqual(["re_dash"]);
    table.findMany.mockResolvedValue([]);
    expect(await liveAnsweredRefundIds({ cardRefundDashboardAnswer: table }, "op-1")).toEqual([]);
    expect(await liveAnsweredRefundIds({}, "op-1")).toEqual([]);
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

  // #5535 (owner decision, 24 Dec 2026): the officers are emailed once of each match the app makes by itself.
  describe("the officers' email", () => {
    const settle = async (harness: ReturnType<typeof txFor>) => {
      const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (client: object) => Promise<unknown>) => fn(harness.tx)) as never);
      try {
        return await settleListedDashboardRefunds({ paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [refund()] });
      } finally {
        spy.mockRestore();
      }
    };
    afterEach(() => sendMatched.mockClear());

    // The webhook sends it after its Xero note (stripe-webhook-alerts.test.ts); a match the runner makes is the sweep's.
    it("MUTATION: is stored with the match by its answer's id only, which the settle hands back and never sends itself", async () => {
      const harness = txFor([operation()]);
      expect((await settle(harness))?.matchedAnswerIds).toEqual(["ans-1"]);
      expect(harness.owed).toEqual([
        {
          key: "once-ever-owed:dashboard-refund-matched:ans-1",
          lastAlertedAt: expect.any(Date),
          replayAlert: { label: "dashboard refund matched alert", alert: { kind: "dashboard-refund-matched", answerId: "ans-1" } },
        },
      ]);
      expect(sendMatched).not.toHaveBeenCalled();
    });

    it("MUTATION: is not raised for a question, nor for a refund already answered when the webhook comes again", async () => {
      const question = txFor([operation(), operation({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2" })]);
      expect((await settle(question))?.matchedAnswerIds).toEqual([]);
      const marked = operation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_dash" }] });
      const stored = { id: "ans-1", stripeRefundId: "re_dash", amountCents: 4_000, answered: true, paymentId: "pay-1", paymentTransactionId: "txn-1", paymentRecoveryOperationId: "op-1", sliceIndex: 0 };
      const replayed = txFor([marked], [stored]);
      expect((await settle(replayed))?.matchedAnswerIds).toEqual([]);
      expect(question.created).toHaveLength(1);
      expect(replayed.created).toEqual([]);
      expect([...question.owed, ...replayed.owed]).toEqual([]);
    });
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
          { ...operation(), paymentId: "pay-1" },
          { ...operation({ id: "op-none" }), id: "op-none", paymentId: "pay-none" },
        ],
        [
          { operationId: "op-1", label: "owed" },
          { operationId: "op-none", label: "clear" },
        ],
      );
      expect(rows[0]).toEqual({
        operationId: "op-1",
        label: "owed",
        dashboardRefunds: [{ answerId: "ans-1", stripeRefundId: "re_dash", amountCents: 4_000, state: "ask" }],
      });
      expect(rows[1]).toEqual({ operationId: "op-none", label: "clear" });
      // #5535: the row an Undo raised names that refund; the rest a part close of it left does not, though its slice still does.
      const plan = [{ paymentTransactionId: "txn-1", amountCents: 4_000, undoneRefundId: "re_undone" }];
      const [undone, rest] = await withListedDashboardRefunds(
        ["card_refund_still_owed_answer-ans9", "card_refund_still_owed_task9"].map((idempotencyKey) => ({ ...operation({ id: idempotencyKey, idempotencyKey, allocationPlan: plan }), paymentId: "pay-none" })),
        [{ operationId: "card_refund_still_owed_answer-ans9" }, { operationId: "card_refund_still_owed_task9" }],
      );
      expect(undone).toEqual({ operationId: "card_refund_still_owed_answer-ans9", undoneRefundId: "re_undone" });
      expect(rest).toEqual({ operationId: "card_refund_still_owed_task9" });
    } finally {
      findAnswers.mockRestore();
      findRefunds.mockRestore();
      findOps.mockRestore();
    }
  });
});

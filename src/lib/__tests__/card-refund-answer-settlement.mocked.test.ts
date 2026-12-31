import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: { paymentTransaction: { findMany: vi.fn() } } }));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));
vi.mock("@/lib/card-refund-stripe-refunds", () => ({ listRefundsOnCardCharge: vi.fn() }));
vi.mock("@/lib/payment-recovery", () => ({ runPaymentRecoveryOperationNow: vi.fn() }));
vi.mock("@/lib/card-refund-debts-read", () => ({ readDebtsTakenTogether: vi.fn() }));
vi.mock("@/lib/card-refund-dead-row-actions", () => ({
  rearmDeadCardRefundRow: vi.fn(),
}));

import { createAuditLog } from "@/lib/audit";
import { CLUB_FORMAT_TEST as format } from "@/lib/__tests__/support/club-format-fixture";
import { listPaymentRefunds, planAnswerUnderLock, recordAnswersOnTheirSlices, sendAnsweredRows, settleAnsweredRows, type CheckedAnswerPlan, type SettledRow } from "@/lib/card-refund-answer-settlement";
import { DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING } from "@/lib/card-refund-dead-row";
import { rearmDeadCardRefundRow } from "@/lib/card-refund-dead-row-actions";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { APP_REFUND_HOLD_REASON, OFFICER_MAY_HAVE_PAID, refundsToCheckIn, refundsToCheckSentence, stoppedOnlyToAsk, STRIPE_MAY_HAVE_REFUNDED_BEFORE, TOLD_TO_PAY_BY_BANK, toldToPayByBank, UNEXPLAINED_REFUND_HOLD_REASON } from "@/lib/card-refund-hold-refunds";
import { NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import { runPaymentRecoveryOperationNow } from "@/lib/payment-recovery";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";

/** The club's money and dates, as a hold's words give them. */
const clubWords = { money: (cents: number) => formatCents(cents, format), date: (at: Date) => at.toISOString().slice(0, 10) };
const raised = new Date("2026-06-30T23:50:00.000Z");
const slice = { paymentTransactionId: "txn-1", amountCents: 8_000 };
const operation = (id: string, over: Partial<PaymentRecoveryOperation> = {}) => ({
  id, bookingId: "booking-1", paymentId: "pay-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5,
  idempotencyKey: `payment_recovery_modification_refund_${id}`, stripeKeyPrefix: `modify_dates_refund_${id}`,
  paymentIntentId: "pi_1", hadIssuedXeroInvoice: null, nextRetryAt: null, processingStartedAt: null, succeededAt: null, carriedAskChallengeIntentId: null, carriedAskChallengeSeenAt: null,
  amountCents: 8_000, allocationPlan: [slice], paymentTransactionId: null, createdAt: raised, updatedAt: raised,
  lastError: refundsToCheckSentence(["re_x"]), ...over,
}) as PaymentRecoveryOperation;
const debtsOf = (rows = [operation("A")], answers: object[] = []) => ({
  payment: { recoveryOperations: rows, refunds: [], dashboardRefundAnswers: answers },
  carriedTo: new Map(), bankCloses: new Map(), keptAtClose: new Map(), unsentOnLedger: new Map(), keptNothingAt: null, cancelledAt: null, unexplainedSinceSeconds: Number.NEGATIVE_INFINITY,
}) as unknown as DebtsTakenTogether;
function transaction() {
  const db = {
    payment: { findUnique: vi.fn() },
    booking: { findUniqueOrThrow: vi.fn().mockResolvedValue({ memberId: "owner" }) },
    paymentRecoveryOperation: {
      updateMany: vi.fn<(args: Prisma.PaymentRecoveryOperationUpdateManyArgs) => Promise<{ count: number }>>().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ allocationPlan: [slice] }),
    },
    cardRefundDashboardAnswer: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  return { db, tx: db as unknown as Prisma.TransactionClient };
}
const settled = (operationId: string, sendAt: Date | null): SettledRow => ({ operationId, kind: "release", sendCents: 8_000, sendAt, on: [], reason: null });

beforeEach(() => vi.clearAllMocks());

describe("answer settlement writes (INV-PAY-190)", () => {
  it("writes every plan before rearming any row, and reads back the persisted plan", async () => {
    const { db, tx } = transaction();
    const debts = debtsOf([operation("A"), operation("B")]);
    const plan: CheckedAnswerPlan = { rows: ["A", "B"].map((operationId) => ({ operationId, kind: "release", plan: [slice], sendCents: 8_000, owedCents: 8_000, reason: null })) };
    vi.mocked(rearmDeadCardRefundRow).mockImplementation(async (_tx, input) => ({ operationId: input.operationId, bookingId: "booking-1", paymentId: "pay-1", owedCents: 8_000, sendAt: raised }));
    await expect(settleAnsweredRows(tx, { plan, debts, listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toEqual([settled("A", raised), settled("B", raised)]);
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "A", status: "FAILED", attempts: 5, allocationPlan: { equals: [slice] } },
      data: { updatedAt: raised, allocationPlan: [slice] },
    });
    expect(db.paymentRecoveryOperation.updateMany.mock.invocationCallOrder[1]).toBeLessThan(vi.mocked(rearmDeadCardRefundRow).mock.invocationCallOrder[0]);
    expect(rearmDeadCardRefundRow).toHaveBeenCalledWith(tx, expect.objectContaining({
      operationId: "A", expectedOwedCents: 8_000, actingMemberId: "officer", read: { allocationPlan: [slice], listed: [] }, releasedBy: ["re_x"],
    }));
  });

  it("losing a plan claim stops before audit or any rearm", async () => {
    const { db, tx } = transaction();
    db.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "close", plan: [slice], sendCents: 0, reason: null }] };
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf(), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).rejects.toMatchObject({ status: 409, message: DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING });
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });

  it("closes a fully paid row and audits it without queueing a send", async () => {
    const { db, tx } = transaction();
    const paid = [{ ...slice, madeRefundId: "re_x" }];
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "close", plan: paid, sendCents: 0, reason: null }] };
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf(), listed: null, stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toEqual([{ operationId: "A", kind: "close", sendCents: 0, sendAt: null, on: [], reason: null }]);
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED", succeededAt: new Date(), nextRetryAt: null, processingStartedAt: null, allocationPlan: paid, lastError: expect.stringContaining(NOTHING_LEFT_OWED_MARKER) }) }));
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ memberId: "officer", actorMemberId: "officer", subjectMemberId: "owner", entityId: "A", category: "payment", action: "booking-payment.card-refund.nothing-left-owed" }), tx);
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });

  it("keeps an unchanged hold without refreshing its time, but guards a changed hold", async () => {
    const { db, tx } = transaction();
    const debts = debtsOf();
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "held", plan: null, sendCents: 0, on: ["re_x"], unexplained: [], beyondDebts: true, owedCents: 8_000, resendsFailure: false, reason: null }] };
    await settleAnsweredRows(tx, { plan, debts, listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords });
    expect(db.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    plan.rows = [{ operationId: "A", kind: "held", plan: null, sendCents: 0, on: ["re_y"], unexplained: [], beyondDebts: true, owedCents: 8_000, resendsFailure: false, reason: null }];
    await settleAnsweredRows(tx, { plan, debts, listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords });
    const write = db.paymentRecoveryOperation.updateMany.mock.calls[0][0];
    expect(write).toMatchObject({ where: { id: "A", status: "FAILED", attempts: 5, lastError: debts.payment.recoveryOperations[0].lastError }, data: { updatedAt: raised } });
    expect(refundsToCheckIn(write.data.lastError as string)).toEqual(["re_y"]);
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });

  it("MUTATION: a row the answer leaves held on another hand-made refund says which, and that one is asked about in the same transaction (ALP-1242)", async () => {
    const { db, tx } = transaction();
    db.cardRefundDashboardAnswer.findMany.mockResolvedValue([{ stripeRefundId: "re_x" }]);
    const debts = debtsOf();
    const byHand = (stripeRefundId: string, amountCents: number) => ({ stripeRefundId, amountCents, paymentTransactionId: "txn-1", status: "succeeded", createdAt: raised, stripeCreatedAt: raised });
    Object.assign(debts.payment, { id: "pay-1", refunds: [byHand("re_x", 5_000), byHand("re_y", 1_000)] });
    const listed = ["re_x", "re_y"].map((id) => ({ id, amount: 1, status: "succeeded", metadata: {}, paymentTransactionId: "txn-1" }));
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "held", plan: null, sendCents: 0, on: ["re_x", "re_y"], unexplained: ["re_y"], beyondDebts: false, owedCents: 3_000, resendsFailure: false, reason: null }] };
    await expect(settleAnsweredRows(tx, { plan, debts, listed, stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toMatchObject([{ kind: "held", on: ["re_x", "re_y"], sendCents: 0 }]);
    expect(db.cardRefundDashboardAnswer.create).toHaveBeenCalledExactlyOnceWith({ data: { paymentId: "pay-1", paymentTransactionId: "txn-1", stripeRefundId: "re_y", amountCents: 1_000, answered: false, source: "automatic" } });
    const said = db.paymentRecoveryOperation.updateMany.mock.calls[0]![0].data.lastError as string;
    expect(said).toContain("Stripe refund re_y is $10.00, made on 2026-06-30.");
    expect(said).toContain("If it was goodwill, the app then sends $30.00. If it repaid this card refund, the app sends only the $20.00 left.");
    expect(said).not.toContain("re_x is");
  });

  it("holds the row on the app's own late refund, and keeps the warning that an earlier try may have gone", async () => {
    const { db, tx } = transaction();
    const debts = debtsOf([operation("A", { lastError: `${refundsToCheckSentence(["re_app"])} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` })]);
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "late", plan: null, sendCents: 0, on: ["re_app"], reason: null }] };
    await expect(settleAnsweredRows(tx, { plan, debts, listed: null, stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toMatchObject([{ kind: "late", on: ["re_app"], sendAt: null }]);
    const words = db.paymentRecoveryOperation.updateMany.mock.calls[0]![0].data.lastError as string;
    expect(refundsToCheckIn(words)).toEqual(["re_app"]);
    expect(words).toContain(APP_REFUND_HOLD_REASON);
    expect(words).toContain(STRIPE_MAY_HAVE_REFUNDED_BEFORE);
    db.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
    await expect(settleAnsweredRows(tx, { plan, debts, listed: null, stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).rejects.toMatchObject({ status: 409 });
  });

  it("marks a debt that waits for another refund, and leaves one with no mark as it stands", async () => {
    const { db, tx } = transaction();
    const waits = { kind: "waits" as const, sendCents: 0, for: ["re_y"], reason: null };
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", plan: [{ ...slice, madeRefundId: "re_x" }], ...waits }, { operationId: "B", plan: null, ...waits }] };
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf([operation("A"), operation("B")]), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toMatchObject([{ operationId: "A", on: ["re_y"] }, { operationId: "B", on: ["re_y"] }]);
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ id: "A" }) }));
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });

  it("MUTATION: a row stopped only to ask, which the app then cannot send, stops saying the app still sends it; no other row's words change (ALP-1242)", async () => {
    const asks = `${refundsToCheckSentence(["re_x"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
    const plan: CheckedAnswerPlan = { rows: ["A", "B"].map((operationId) => ({ operationId, kind: "release" as const, plan: null, sendCents: 0, reason: "The payment holds less." })) };
    const { db, tx } = transaction();
    const settle = () => settleAnsweredRows(tx, { plan, debts: debtsOf([operation("A", { lastError: asks }), operation("B")]), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords });
    await expect(settle()).resolves.toMatchObject([{ operationId: "A", sendCents: 0, sendAt: null }, { operationId: "B", sendCents: 0, sendAt: null }]);
    const lastError = `${asks} ${OFFICER_MAY_HAVE_PAID}`;
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "A", status: "FAILED", attempts: 5, lastError: asks }, data: { lastError, updatedAt: raised } });
    expect([asks, lastError].map((words) => stoppedOnlyToAsk({ status: "FAILED", lastError: words }))).toEqual([true, false]);
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
    db.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
    await expect(settle()).rejects.toMatchObject({ status: 409 });
  });

  it("MUTATION: where the payment holds too little to send it, the row says an officer was told to pay it: the app never sends it after that (ALP-1242)", async () => {
    const asks = `${refundsToCheckSentence(["re_x"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "release", plan: null, sendCents: 0, owedCents: 7_000, paymentShort: "by-bank", reason: "The payment holds less." }] };
    const { db, tx } = transaction();
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf([operation("A", { lastError: asks })]), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toMatchObject([{ operationId: "A", sendCents: 0, sendAt: null }]);
    const lastError = `${asks} ${TOLD_TO_PAY_BY_BANK}`;
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "A", status: "FAILED", attempts: 5, lastError: asks }, data: { lastError, updatedAt: raised } });
    // A replaced payment's refund closes by bank only whole: nobody was sent to pay it, so its words stay and the card can be tried once there is room.
    db.paymentRecoveryOperation.updateMany.mockClear();
    plan.rows[0]!.paymentShort = "see-row";
    await settleAnsweredRows(tx, { plan, debts: debtsOf([operation("A", { lastError: asks })]), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords });
    expect(db.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect([asks, lastError].map((words) => [stoppedOnlyToAsk({ status: "FAILED", lastError: words }), toldToPayByBank({ status: "FAILED", lastError: words })])).toEqual([[true, false], [false, true]]);
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });

  it("MUTATION: puts a row back for what it owes, and tells the officer what the app sends (ALP-1242)", async () => {
    const { tx } = transaction();
    vi.mocked(rearmDeadCardRefundRow).mockResolvedValue({ operationId: "A", bookingId: "booking-1", paymentId: "pay-1", owedCents: 60_000, sendAt: raised });
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "release", plan: null, sendCents: 50_000, owedCents: 60_000, reason: null }] };
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf(), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toMatchObject([{ sendCents: 50_000 }]);
    expect(rearmDeadCardRefundRow).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ expectedOwedCents: 60_000 }));
  });

  it("writes a refused part's cut but does not rearm it", async () => {
    const { db, tx } = transaction();
    const plan: CheckedAnswerPlan = { rows: [{ operationId: "A", kind: "part", plan: [slice], sendCents: 0, reason: "The charge no longer holds the rest." }] };
    await expect(settleAnsweredRows(tx, { plan, debts: debtsOf(), listed: [], stripeRefundId: "re_x", actingMemberId: "officer", words: clubWords })).resolves.toEqual([{ operationId: "A", kind: "part", sendCents: 0, sendAt: null, on: [], reason: plan.rows[0].reason }]);
    expect(db.paymentRecoveryOperation.updateMany).toHaveBeenCalledOnce();
    expect(rearmDeadCardRefundRow).not.toHaveBeenCalled();
  });
});

describe("answer reads and compare-and-set failures", () => {
  it("refuses an answer when either locked debt or payment disappeared", async () => {
    for (const missing of ["debt", "payment"]) {
      const { db, tx } = transaction();
      vi.mocked(readDebtsTakenTogether).mockResolvedValue(missing === "debt" ? null : debtsOf());
      db.payment.findUnique.mockResolvedValue(missing === "payment" ? null : {});
      await expect(planAnswerUnderLock(tx, { paymentId: "pay-1", bookingId: "booking-1", stripeRefundId: "re_x", paymentTransactionId: "txn-1", amountCents: 5_000, debtId: "A" }, [], 3_000)).rejects.toMatchObject({ status: 409 });
    }
  });

  it("moves no answer while its debt has no slice marked, and refuses where the debts are gone", async () => {
    const { db, tx } = transaction();
    vi.mocked(readDebtsTakenTogether).mockResolvedValueOnce(debtsOf([operation("A")], [
      { stripeRefundId: "re_x", answered: true, paymentRecoveryOperationId: "A", sliceIndex: null },
      { stripeRefundId: "re_none", answered: true, paymentRecoveryOperationId: null, sliceIndex: null },
      { stripeRefundId: "re_asked", answered: false, paymentRecoveryOperationId: null, sliceIndex: null },
    ])).mockResolvedValueOnce(null);
    await expect(recordAnswersOnTheirSlices(tx, { paymentId: "pay-1", bookingId: "booking-1" })).resolves.toEqual([]);
    await expect(recordAnswersOnTheirSlices(tx, { paymentId: "pay-1", bookingId: "booking-1" })).rejects.toMatchObject({ status: 409 });
    expect(db.cardRefundDashboardAnswer.updateMany).not.toHaveBeenCalled();
  });

  it("does not silently lose a moved answer's slice claim", async () => {
    const { db, tx } = transaction();
    vi.mocked(readDebtsTakenTogether).mockResolvedValue(debtsOf([operation("A", { allocationPlan: [{ ...slice, madeRefundId: "re_x" }] })], [{ stripeRefundId: "re_x", answered: true, paymentRecoveryOperationId: "A", sliceIndex: null }]));
    db.cardRefundDashboardAnswer.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(recordAnswersOnTheirSlices(tx, { paymentId: "pay-1", bookingId: "booking-1" })).rejects.toMatchObject({ status: 409 });
    await expect(recordAnswersOnTheirSlices(tx, { paymentId: "pay-1", bookingId: "booking-1" })).resolves.toEqual(["re_x"]);
    expect(db.cardRefundDashboardAnswer.updateMany).toHaveBeenCalledWith({ where: { stripeRefundId: "re_x", undoneAt: null, answered: true, paymentRecoveryOperationId: "A" }, data: { paymentRecoveryOperationId: "A", sliceIndex: 0 } });
  });
});

describe("provider reads before locks and sending after commit", () => {
  it("lists only captured Stripe charges, preserving each refund's charge", async () => {
    vi.mocked(prisma.paymentTransaction.findMany).mockResolvedValue([
      { id: "txn-1", source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: "pi_1" },
      { id: "txn-2", source: "STRIPE", status: "PARTIALLY_REFUNDED", stripePaymentIntentId: "pi_2" },
      { id: "unpaid", source: "STRIPE", status: "PENDING", stripePaymentIntentId: "pi_no" },
      { id: "bank", source: "INTERNET_BANKING", status: "SUCCEEDED", stripePaymentIntentId: null },
    ] as never);
    vi.mocked(listRefundsOnCardCharge).mockResolvedValue([{ id: "re_x", amount: 5_000, status: "succeeded", metadata: {} }] as never);
    await expect(listPaymentRefunds("pay-1")).resolves.toEqual(["txn-1", "txn-2"].map((paymentTransactionId) => ({ id: "re_x", amount: 5_000, status: "succeeded", metadata: {}, paymentTransactionId })));
    expect(listRefundsOnCardCharge).toHaveBeenCalledTimes(2);
  });

  it("discards a partial listing when a later charge cannot be read", async () => {
    vi.mocked(prisma.paymentTransaction.findMany).mockResolvedValue(["1", "2"].map((id) => ({ id, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: `pi_${id}` })) as never);
    vi.mocked(listRefundsOnCardCharge).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("unavailable"));
    await expect(listPaymentRefunds("pay-1")).resolves.toBeNull();
  });

  it("runs only due rows, including the exact boundary, in settlement order", async () => {
    const now = new Date();
    await sendAnsweredRows([settled("none", null), settled("future", new Date(now.getTime() + 1)), settled("due", now), settled("past", raised)], format);
    expect(vi.mocked(runPaymentRecoveryOperationNow).mock.calls).toEqual([["due", format], ["past", format]]);
  });

  it("leaves future rows queued, and propagates a runner failure", async () => {
    await sendAnsweredRows([settled("future", new Date("2026-07-02T00:00:00.000Z"))], format);
    expect(runPaymentRecoveryOperationNow).not.toHaveBeenCalled();
    vi.mocked(runPaymentRecoveryOperationNow).mockRejectedValueOnce(new Error("runner failed"));
    await expect(sendAnsweredRows([settled("first", raised), settled("second", raised)], format)).rejects.toThrow("runner failed");
    expect(runPaymentRecoveryOperationNow).toHaveBeenCalledTimes(1);
  });
});

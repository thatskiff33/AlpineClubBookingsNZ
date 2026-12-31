import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: { payment: { findMany: vi.fn() } } }));
vi.mock("@/lib/payment-recovery", () => ({ runPaymentRecoveryOperationNow: vi.fn() }));
vi.mock("@/lib/card-refund-dead-row-actions", () => ({ rearmDeadCardRefundRow: vi.fn() }));
vi.mock("@/lib/card-refund-debts-read", () => ({ readDebtsTakenTogether: vi.fn() }));
vi.mock("@/lib/card-refund-dashboard-answer-store", () => ({ liveAnswersOnPayments: vi.fn() }));

import { withAnswerOptions, answerOutcomes } from "@/lib/card-refund-answer-options";
import { ANSWER_STRIPE_UNREADABLE, answerRefusedBecause, planAnswerUnderLock, planCheckedAnswer, recordedAnsweredRefunds } from "@/lib/card-refund-answer-settlement";
import type { GivenAnswer } from "@/lib/card-refund-answer-plan";
import { liveAnswersOnPayments } from "@/lib/card-refund-dashboard-answer-store";
import type { DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { refundsToCheckSentence, STRIPE_MAY_HAVE_REFUNDED_BEFORE, UNEXPLAINED_REFUND_HOLD_REASON } from "@/lib/card-refund-hold-refunds";
import { cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";

const raised = new Date("2026-06-30T23:00:00.000Z");
const made = new Date("2026-06-30T23:10:00.000Z");
const given: GivenAnswer = { stripeRefundId: "re_x", paymentTransactionId: "txn-1", amountCents: 5_000, debtId: "A" };
function fixture(over: Partial<PaymentRecoveryOperation> = {}) {
  const row = {
    id: "A", paymentId: "pay-1", bookingId: "booking-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5,
    idempotencyKey: "payment_recovery_modification_refund_A", stripeKeyPrefix: "modify_dates_refund_A", amountCents: 8_000,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], paymentTransactionId: null,
    paymentIntentId: "pi_1", hadIssuedXeroInvoice: null, nextRetryAt: null, processingStartedAt: null, succeededAt: null, carriedAskChallengeIntentId: null, carriedAskChallengeSeenAt: null,
    createdAt: raised, updatedAt: raised, lastError: refundsToCheckSentence(["re_x"]), ...over,
  } as PaymentRecoveryOperation;
  const refund = { stripeRefundId: "re_x", paymentTransactionId: "txn-1", amountCents: 5_000, status: "succeeded", createdAt: made, stripeCreatedAt: made };
  const payment = {
    id: "pay-1", source: "STRIPE", _count: { transactions: 1 }, additionalAmountCents: 0, additionalPaymentStatus: null, booking: { status: "CONFIRMED", manualRefundTasks: [], creditsFromCancellation: [], creditsApplied: [], organiserSettled: false, parentBookingId: null }, status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 5_000,
    recoveryOperations: [row], refunds: [refund], dashboardRefundAnswers: [], transactions: [],
  } as unknown as DeadCardRefundPayment;
  const debts = { payment, carriedTo: new Map(), bankCloses: new Map(), keptAtClose: new Map(), unsentOnLedger: new Map(), keptNothingAt: null, cancelledAt: null, unexplainedSinceSeconds: Number.NEGATIVE_INFINITY } as unknown as DebtsTakenTogether;
  const findUnique = vi.fn().mockResolvedValue(payment);
  const tx = { payment: { findUnique } } as unknown as Prisma.TransactionClient;
  vi.mocked(readDebtsTakenTogether).mockResolvedValue(debts);
  return { row, payment, debts, tx };
}
const lockedGiven = { ...given, paymentId: "pay-1", bookingId: "booking-1" };
beforeEach(() => vi.clearAllMocks());

describe("preview and locked answer share real decisions (INV-SSOT, INV-PAY-190)", () => {
  it("refuses an unreadable Stripe listing when the recorded answer would send the rest", async () => {
    const { tx } = fixture();
    await expect(planAnswerUnderLock(tx, lockedGiven, null, 3_000)).rejects.toMatchObject({ status: 409, message: ANSWER_STRIPE_UNREADABLE });
  });

  it("allows an answer that closes the whole debt without a Stripe listing", async () => {
    const { tx, debts } = fixture();
    debts.payment.refunds[0].amountCents = 8_000;
    await expect(planAnswerUnderLock(tx, { ...lockedGiven, amountCents: 8_000 }, null, 0)).resolves.toMatchObject({ plan: { rows: [{ kind: "close", sendCents: 0 }] } });
  });

  it("rejects stale consent to a different send amount", async () => {
    const { tx, debts } = fixture();
    await expect(planAnswerUnderLock(tx, lockedGiven, recordedAnsweredRefunds(debts, "re_x"), 3_001)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed") });
  });

  it("refuses to increase the send if Stripe no longer lists the dashboard refund", async () => {
    const { tx } = fixture();
    await expect(planAnswerUnderLock(tx, lockedGiven, [], 3_000)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed") });
  });

  it("a late whole refund can reduce the previewed send to zero", async () => {
    const { tx, row, debts } = fixture();
    const own = { id: "re_late", amount: 8_000, status: "succeeded" as const, paymentTransactionId: "txn-1", metadata: { ...cardRefundOperationRefundMetadata(row), refundSliceKey: "modify_dates_refund_A_txn-1_8000" } };
    await expect(planAnswerUnderLock(tx, lockedGiven, [...recordedAnsweredRefunds(debts, "re_x"), own], 3_000)).resolves.toMatchObject({ plan: { rows: [{ kind: "late", on: ["re_late"], sendCents: 0 }] } });
  });

  it("keeps a row held when the retry safety check refuses its remaining plan", () => {
    const { debts, payment } = fixture({ lastError: `${refundsToCheckSentence(["re_x"])} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` });
    // The real retry safety rule refuses a request whose earlier result is unknown.
    const plan = planCheckedAnswer(debts, payment, given, recordedAnsweredRefunds(debts, "re_x"));
    expect(plan).toMatchObject({ rows: [{ kind: "part", sendCents: 0, reason: expect.any(String) }] });
  });

  it("returns the refusal rather than attempting to check a vanished debt", async () => {
    const { tx } = fixture();
    await expect(planAnswerUnderLock(tx, { ...lockedGiven, debtId: "gone" }, [], 0)).resolves.toEqual({ refusal: "debt-changed" });
  });

  it("explains failure re-sends differently while money is still owed", () => {
    expect(answerRefusedBecause("resends-failure", 1)).toContain("do not pay that amount again");
    expect(answerRefusedBecause("resends-failure", 0)).toContain("close it with Nothing left owed");
  });
});

describe("answer options refuse with the same plan the writer uses", () => {
  it("shows a processing debt's refusal and still offers the goodwill answer", async () => {
    const { row, payment } = fixture({ status: "PROCESSING" });
    vi.mocked(liveAnswersOnPayments).mockResolvedValue([]);
    vi.mocked(prisma.payment.findMany).mockResolvedValue([payment] as never);
    const result = await withAnswerOptions([row], [{ operationId: "A", owedCents: 8_000, dashboardRefunds: [{ stripeRefundId: "re_x", amountCents: 5_000, state: "ask" as const, answerId: "answer-1" }] }]);
    expect(result[0].dashboardRefunds?.[0].options).toMatchObject([
      { debt: { operationId: "A" }, refusal: expect.stringContaining("being sent"), rows: [] },
      { debt: null, refusal: null, rows: [] },
    ]);
  });

  const listed = { operationId: "A", owedCents: 8_000 };
  const asks = async (row: PaymentRecoveryOperation, payment: DeadCardRefundPayment, answers: object[], shown: Parameters<typeof withAnswerOptions>[1][number] = listed) => {
    vi.mocked(liveAnswersOnPayments).mockResolvedValue(answers.map((answer) => ({ id: "answer-1", paymentId: "pay-1", stripeRefundId: "re_x", paymentTransactionId: "txn-1", amountCents: 5_000, source: "officer", answered: true, ...answer })) as never);
    vi.mocked(prisma.payment.findMany).mockResolvedValue([payment] as never);
    return (await withAnswerOptions([row], [shown]))[0]!;
  };

  it("asks about a refund the hold names though no question was stored, and says what each answer sends", async () => {
    const { row, payment } = fixture();
    const shown = await asks(row, payment, []);
    expect(shown.answerDebts).toEqual([{ operationId: "A", amountCents: 8_000, raisedAt: raised.toISOString(), closed: false }]);
    expect(shown.dashboardRefunds).toMatchObject([{ stripeRefundId: "re_x", amountCents: 5_000, state: "ask", options: [
      { debt: { operationId: "A" }, refusal: null, rows: [{ operationId: "A", kind: "part", sendCents: 3_000 }] },
      { debt: null, refusal: null, rows: [{ operationId: "A", kind: "release", sendCents: 8_000 }] },
    ] }]);
    expect(shown.dashboardRefunds![0]).not.toHaveProperty("answerId");
  });

  it("MUTATION: is to be paid by bank where the payment holds too little, but not a replaced payment's refund, which closes only whole (ALP-1242)", () => {
    const short = (over: object) => {
      const { debts, payment } = fixture({ lastError: `${refundsToCheckSentence(["re_x"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`, ...over } as object);
      Object.assign(payment, { refundedAmountCents: 53_000 });
      return planCheckedAnswer(debts, payment, { ...given, debtId: null }, recordedAnsweredRefunds(debts, "re_x"));
    };
    expect(short({})).toMatchObject({ rows: [{ sendCents: 0, owedCents: 7_000, paymentShort: "by-bank" }] });
    expect(short({ type: "REFUND_SUPERSEDED_PAYMENT" })).toMatchObject({ rows: [{ sendCents: 0, owedCents: 7_000, paymentShort: "see-row" }] });
  });

  it("MUTATION: names a replaced payment's refund by what its charge has left, as the row does (ALP-1242)", async () => {
    const charge = { paymentId: "pay-1", amountCents: 8_000, refundedAmountCents: 2_000 };
    const { row, payment, debts } = fixture({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-old", paymentTransaction: charge, lastError: `${refundsToCheckSentence(["re_x"])} ${UNEXPLAINED_REFUND_HOLD_REASON}` } as object);
    const early = new Date(raised.getTime() - 60_000);
    payment.refunds.push({ ...payment.refunds[0]!, stripeRefundId: "re_early", paymentTransactionId: "txn-old", amountCents: 2_000, createdAt: early, stripeCreatedAt: early });
    Object.assign(debts, { unsentOnLedger: new Map([["A", 6_000]]) });
    const shown = await asks(row, payment, []);
    expect(shown.answerDebts).toMatchObject([{ operationId: "A", amountCents: 6_000 }]);
    expect(shown.dashboardRefunds![0]!.options).toMatchObject([
      { debt: { amountCents: 6_000 }, rows: [{ kind: "part", sendCents: 1_000 }] }, { debt: null, rows: [{ kind: "release", sendCents: 6_000 }] },
    ]);
  });

  it("offers the stored answer again where the row is held on it since, and that settles it", async () => {
    const { row, payment } = fixture();
    expect((await asks(row, payment, [{ paymentRecoveryOperationId: null }])).dashboardRefunds).toMatchObject([
      { answerId: "answer-1", state: "paid-another", options: [{ debt: null, rows: [{ kind: "release" }] }] },
    ]);
  });

  it.each<[string, object, object]>([
    ["the app's own match named the refund", {}, { source: "automatic", paymentRecoveryOperationId: null }],
    ["the row is not held on it any more", { status: "PROCESSING" }, { paymentRecoveryOperationId: null }],
    ["the debt the answer named has gone", {}, { paymentRecoveryOperationId: "gone" }],
  ])("asks nothing again where %s", async (_name, over, answer) => {
    const { row, payment } = fixture(over);
    expect(await asks(row, payment, [answer])).toEqual(listed);
  });

  it("still shows an answer recorded on the row, without options, where giving it again settles nothing", async () => {
    const { row, payment } = fixture({ status: "PROCESSING" });
    const choice = { stripeRefundId: "re_x", amountCents: 5_000, state: "pays-none" as const, answerId: "answer-1" };
    expect((await asks(row, payment, [{ paymentRecoveryOperationId: null }], { ...listed, dashboardRefunds: [choice] })).dashboardRefunds).toEqual([{ ...choice, madeAt: payment.refunds[0]!.stripeCreatedAt!.toISOString() }]);
  });

  it.each<[string, object]>([
    ["is not recorded", { stripeRefundId: "re_other" }],
    ["failed", { status: "failed" }],
    ["is on no known charge", { paymentTransactionId: null }],
  ])("asks nothing about a named refund that %s", async (_name, over) => {
    const { row, payment, debts } = fixture();
    debts.payment.refunds[0] = { ...debts.payment.refunds[0]!, ...over };
    expect(await asks(row, payment, [])).toEqual(listed);
  });

  it("refuses the debt already marked with the refund, and shows the row as it is when its payment is gone", async () => {
    const { row, payment } = fixture({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_x" }] });
    expect((await asks(row, payment, [])).dashboardRefunds![0]!.options![0]).toMatchObject({ refusal: expect.stringContaining("already paid another card refund"), rows: [] });
    vi.mocked(prisma.payment.findMany).mockResolvedValue([]);
    expect(await withAnswerOptions([row], [listed])).toEqual([listed]);
  });

  it("leaves rows alone when there is no answer table", async () => {
    const { row } = fixture();
    vi.mocked(liveAnswersOnPayments).mockResolvedValue(null);
    const rows = [{ operationId: "A", owedCents: 8_000 }];
    await expect(withAnswerOptions([row], rows)).resolves.toEqual(rows);
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
  });

  it("shows future sends as instants and due sends without a second client clock decision", () => {
    const now = new Date();
    const outcome = { operationId: "A", kind: "part" as const, sendCents: 3_000, reason: null, on: [] };
    expect(answerOutcomes([{ ...outcome, sendAt: now }, { ...outcome, sendAt: new Date(now.getTime() + 1) }, { ...outcome, sendAt: null }], now).map(({ sendAt }) => sendAt)).toEqual([null, "2026-07-01T00:00:00.001Z", null]);
  });
});

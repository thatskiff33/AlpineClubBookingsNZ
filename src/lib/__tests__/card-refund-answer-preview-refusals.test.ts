import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: { payment: { findMany: vi.fn() } } }));
vi.mock("@/lib/payment-recovery", () => ({ runPaymentRecoveryOperationNow: vi.fn() }));
vi.mock("@/lib/card-refund-dead-row-actions", () => ({ STRIPE_UNREADABLE: "Stripe unreadable", rearmDeadCardRefundRow: vi.fn() }));
vi.mock("@/lib/card-refund-debts-read", () => ({ readDebtsTakenTogether: vi.fn() }));
vi.mock("@/lib/card-refund-dashboard-answer-store", () => ({ liveAnswersOnPayments: vi.fn() }));

import { withAnswerOptions, answerOutcomes } from "@/lib/card-refund-answer-options";
import { answerRefusedBecause, planAnswerUnderLock, planCheckedAnswer, recordedAnsweredRefunds } from "@/lib/card-refund-answer-settlement";
import type { GivenAnswer } from "@/lib/card-refund-answer-plan";
import { liveAnswersOnPayments } from "@/lib/card-refund-dashboard-answer-store";
import type { DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { refundsToCheckSentence, STRIPE_MAY_HAVE_REFUNDED_BEFORE } from "@/lib/card-refund-hold-refunds";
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
  const debts = { payment, carriedTo: new Map(), bankCloses: new Map(), keptAtClose: new Map(), unsentOnLedger: new Map(), keptNothingAt: null } as unknown as DebtsTakenTogether;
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
    await expect(planAnswerUnderLock(tx, lockedGiven, null, 3_000)).rejects.toMatchObject({ status: 409, message: "Stripe unreadable" });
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

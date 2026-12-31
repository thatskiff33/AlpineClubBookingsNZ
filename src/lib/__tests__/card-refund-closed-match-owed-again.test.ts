/**
 * #5535 (`INV-PAY-176`): an officer's Undo of a match whose card refund has closed, as the door runs it. The debt is owed
 * again on one row nothing sends, in cents; a lost claim or a refusal writes nothing; and after the commit the charge's
 * other Stripe refunds are read once more, so one that really paid the debt is asked about. What is refused, and why, is
 * `closedMatchUndo`'s own test; the locks are the real-PostgreSQL suites'.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settle, listed, alerts } = vi.hoisted(() => ({
  settle: vi.fn<(input: unknown) => Promise<{ matchedAnswerIds: string[] } | null>>(async () => null),
  listed: vi.fn<(paymentIntentId: string) => Promise<Array<{ id: string; amount: number; status: string }>>>(async () => []),
  alerts: vi.fn<(ids: readonly string[]) => Promise<void>>(async () => undefined),
}));
vi.mock("@/lib/card-refund-dashboard-answer-store", async (original) => ({
  ...((await original()) as typeof import("@/lib/card-refund-dashboard-answer-store")),
  settleListedDashboardRefunds: settle,
}));
vi.mock("@/lib/card-refund-stripe-refunds", () => ({ listRefundsOnCardCharge: listed }));
vi.mock("@/lib/dashboard-refund-match-alert", () => ({ sendDashboardRefundMatchedAlerts: alerts }));

import { CLOSED_MATCH_NOT_UNDOABLE, MATCH_TOO_LITTLE_LEFT } from "@/lib/card-refund-closed-match-undo";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { dashboardRefundRefusedAdvice, dashboardRefundUndoRefused } from "@/lib/dashboard-refund-match-note";
import { prisma } from "@/lib/prisma";

const RAISED = new Date("2026-06-20T00:00:00.000Z");
const REFUNDED = new Date("2026-06-20T01:00:00.000Z");
const CLOSED = new Date("2026-06-20T02:00:00.000Z");

const operation = (over: object = {}) => ({
  id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 5, nextRetryAt: null, processingStartedAt: null, idempotencyKey: "payment_recovery_modification_refund_mod-1",
  stripeKeyPrefix: null, amountCents: 8_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }], bookingId: "b-1", paymentId: "pay-1",
  paymentTransactionId: null, paymentIntentId: "pi_1", createdAt: RAISED, succeededAt: CLOSED, lastError: null, ...over,
});
const recorded = (stripeRefundId: string, createdAt = REFUNDED) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt, stripeCreatedAt: createdAt });

/** A 200.00 card payment whose 80.00 card refund closed on dashboard refund `re_dash`, on the answer `ans-1`. */
function harness({ row = operation(), others = [] as Array<ReturnType<typeof operation>>, refunds = [recorded("re_dash")], amountCents = 20_000, claims = 1, answered = true, stillLive = 1 } = {}) {
  const prior = { id: "ans-1", stripeRefundId: "re_dash", amountCents: 8_000, answered, source: "automatic", paymentId: "pay-1", paymentTransactionId: "txn-1", paymentRecoveryOperationId: answered ? "op-1" : null, sliceIndex: 0 };
  const payment = {
    id: "pay-1", bookingId: "b-1", xeroInvoiceId: null, source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents, refundedAmountCents: 8_000 * refunds.length, additionalAmountCents: 0, additionalPaymentStatus: null,
    _count: { transactions: 1 }, transactions: [], recoveryOperations: [row, ...others], refunds,
    booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
    dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered, source: "automatic", paymentRecoveryOperationId: prior.paymentRecoveryOperationId }],
  };
  const writes = { plans: [] as unknown[], raised: [] as Array<Record<string, unknown>>, questions: [] as unknown[], audits: [] as Array<{ metadata: Record<string, unknown> }> };
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    // No migration history: every refund counts as new.
    $queryRaw: vi.fn(async () => [{ present: false }]),
    payment: { findUnique: vi.fn(async () => payment) },
    paymentRecoveryOperation: {
      findMany: vi.fn(async () => [row, ...others]),
      findUnique: vi.fn(async () => row),
      updateMany: vi.fn(async ({ data }: { data: { allocationPlan: unknown } }) => (claims === 1 && writes.plans.push(data.allocationPlan), { count: claims })),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => (writes.raised.push(data), { id: "op-again" })),
    },
    cardRefundDashboardAnswer: {
      findMany: vi.fn(async () => [prior]),
      create: vi.fn(async ({ data }: { data: unknown }) => (writes.questions.push(data), { id: "ans-2" })),
      updateMany: vi.fn(async () => ({ count: stillLive })),
      count: vi.fn(async () => 0),
    },
    paymentTransaction: { findMany: vi.fn(async () => []) },
    manualRefundTask: { findMany: vi.fn(async () => []) },
    bookingEvent: { findFirst: vi.fn(async () => null) },
    // A booking with no journal: what the journal records is card-refund-dashboard-answer-journal.realdb.test.ts.
    memberMoneyEvent: { findUnique: vi.fn(async () => null) },
    auditLog: { findMany: vi.fn(async () => []), create: vi.fn(async ({ data }: { data: { metadata: Record<string, unknown> } }) => (writes.audits.push(data), {})) },
  };
  vi.spyOn(prisma, "$transaction").mockImplementation(((run: (client: object) => Promise<unknown>) => run(tx)) as never);
  return writes;
}
const undo = () => undoDashboardRefundAnswer({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "member-1" });
const nothing = { plans: [], raised: [], questions: [], audits: [] };

beforeEach(() => {
  vi.spyOn(prisma.paymentRecoveryOperation, "findUnique").mockResolvedValue({ paymentId: "pay-1", payment: { recoveryOperations: [] } } as never);
  vi.spyOn(prisma.paymentTransaction, "findMany").mockResolvedValue([] as never);
  vi.spyOn(prisma.paymentTransaction, "findUnique").mockResolvedValue({ stripePaymentIntentId: "pi_1" } as never);
  vi.spyOn(prisma.paymentRefund, "findMany").mockResolvedValue([] as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const mock of [settle, listed, alerts]) mock.mockClear();
});

describe("undoing a match after its card refund closed", () => {
  it("MUTATION: owes exactly 80.00 again on one row with its attempts spent, and the closed row says its debt moved", async () => {
    const writes = harness();
    await undo();
    expect(writes.plans).toEqual([[{ paymentTransactionId: "txn-1", amountCents: 8_000, owedAgain: true }]]);
    expect(writes.raised).toHaveLength(1);
    expect(writes.raised[0]).toMatchObject({
      status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, amountCents: 8_000, bookingId: "b-1", paymentId: "pay-1", idempotencyKey: "card_refund_still_owed_answer-ans-1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, undoneRefundId: "re_dash", owedSince: RAISED.toISOString(), madeByOperationId: "op-1" }],
      lastError: expect.stringContaining("Nothing has been sent."),
    });
    expect(writes.questions).toEqual([expect.objectContaining({ stripeRefundId: "re_dash", amountCents: 8_000, answered: false, source: "undo" })]);
    expect(writes.audits[0]?.metadata).toMatchObject({ operationId: "op-1", owedAgainOperationId: "op-again" });
  });

  it("MUTATION: where the app's own 80.00 had paid it too and counted on another debt, the row says who paid it and that nothing is owed there", async () => {
    const other = operation({ id: "op-2", status: "PENDING", idempotencyKey: "payment_recovery_modification_refund_mod-2", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }] });
    const writes = harness({ row: operation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash", ownRefundIds: ["re_own"] }] }), others: [other], refunds: [recorded("re_dash"), recorded("re_own")], amountCents: 40_000 });
    await undo();
    expect(writes.raised).toEqual([expect.objectContaining({
      amountCents: 8_000, allocationPlan: [expect.objectContaining({ amountCents: 8_000, madeRefundId: "re_own", undoneRefundId: "re_dash" })],
      lastError: expect.stringContaining("Stripe refund re_own had paid it too, so nothing is owed here"),
    })]);
  });

  it("MUTATION: raises nothing when another writer changed the closed row, or answered first", async () => {
    const lost = harness({ claims: 0 });
    await expect(undo()).rejects.toMatchObject({ status: 409 });
    expect(lost).toEqual(nothing);
    const second = harness({ stillLive: 0 });
    await expect(undo()).rejects.toMatchObject({ status: 409 }); // the transaction takes the row back with it
    expect([second.questions, second.audits]).toEqual([[], []]);
    expect(listed).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses, writing nothing, where the payment no longer holds the 80.00, or it was closed as a group's refund", async () => {
    const short = harness({ amountCents: 15_000 }); // 70.00 left
    await expect(undo()).rejects.toMatchObject({ status: 409, message: `${MATCH_TOO_LITTLE_LEFT} ${dashboardRefundRefusedAdvice("re_dash")}` });
    expect(short).toEqual(nothing);
    const none = harness({ row: operation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_other" }] }) });
    await expect(undo()).rejects.toMatchObject({ status: 409, message: `${CLOSED_MATCH_NOT_UNDOABLE} ${dashboardRefundRefusedAdvice("re_dash")}` });
    expect(none).toEqual(nothing);
  });

  it.each(["open", "closed"])("MUTATION: refused beside another 80.00 card refund, %s, it says what to pay in each case, and nothing of closing this one", async (state) => {
    const other = operation({ id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...(state === "open" ? { status: "PENDING", succeededAt: null } : {}) });
    const writes = harness({ others: [other], amountCents: 15_000 });
    const message = dashboardRefundUndoRefused({ refusal: MATCH_TOO_LITTLE_LEFT, stripeRefundId: "re_dash", equalDebtAmount: "$80.00", stillOpen: false });
    expect(message).toContain("This booking has another $80.00 card refund.");
    await expect(undo()).rejects.toMatchObject({ status: 409, message });
    expect(writes).toEqual(nothing);
  });
});

describe("the charge's other Stripe refunds, read once more after the Undo", () => {
  const charge = [
    { id: "re_dash", amount: 8_000, status: "succeeded" },
    { id: "re_other", amount: 8_000, status: "succeeded" },
    { id: "re_unrecorded", amount: 3_000, status: "succeeded" },
    { id: "re_failed", amount: 1_000, status: "failed" },
  ];
  beforeEach(() => {
    listed.mockResolvedValue(charge);
    vi.mocked(prisma.paymentRefund.findMany).mockResolvedValue([{ stripeRefundId: "re_dash" }, { stripeRefundId: "re_other" }, { stripeRefundId: "re_failed" }] as never);
  });

  it("MUTATION: hands over only refunds recorded and made, and matches none by itself beside one of its amount it left out", async () => {
    harness();
    settle.mockResolvedValueOnce({ matchedAnswerIds: ["ans-9"] });
    await undo();
    expect(listed).toHaveBeenCalledWith("pi_1");
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith({ paymentId: "pay-1", paymentTransactionId: "txn-1", refunds: [charge[0], charge[1]], askOnlyCents: new Set([3_000, 1_000]) });
    expect(alerts).toHaveBeenCalledWith(["ans-9"]);
  });

  it("MUTATION: runs a settle that lost once more; one that fails twice, or a charge that cannot be read, leaves the Undo standing", async () => {
    const lostOnce = harness();
    settle.mockRejectedValueOnce(new Error("lost to the runner"));
    await undo();
    expect(settle).toHaveBeenCalledTimes(2);
    expect(alerts).toHaveBeenCalledWith([]);
    expect(lostOnce.raised).toHaveLength(1);

    alerts.mockClear();
    settle.mockRejectedValueOnce(new Error("lost")).mockRejectedValueOnce(new Error("lost again"));
    const lostTwice = harness();
    await expect(undo()).resolves.toBeUndefined();
    expect([lostTwice.raised.length, alerts.mock.calls.length]).toEqual([1, 0]);

    listed.mockRejectedValueOnce(new Error("Stripe is down"));
    const unread = harness();
    await expect(undo()).resolves.toBeUndefined();
    expect(unread.raised).toHaveLength(1);
  });

  it("reads nothing for a charge with no card payment behind it", async () => {
    harness();
    vi.mocked(prisma.paymentTransaction.findUnique).mockResolvedValue({ stripePaymentIntentId: null } as never);
    await undo();
    expect(listed).not.toHaveBeenCalled();
  });
});

describe("recording which card refund a dashboard refund paid", () => {
  // The refund counts on the row by its amount while the question is open, so the officer's screen says nothing is owed.
  const paidThis = () => answerDashboardRefund({ operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "member-1", expectedOwedCents: 0, paysNone: false });
  const open = (over: object = {}) => operation({ status: "FAILED", succeededAt: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], ...over });

  it("MUTATION: marks nothing on a card refund that re-sends one Stripe failed: that failure's credit note would cover it", async () => {
    const writes = harness({ answered: false, row: open({ idempotencyKey: "card_refund_failed_later_re_gone" }) });
    await expect(paidThis()).rejects.toThrow(/re-sends a refund Stripe failed.* If the dashboard refund paid this debt, close it with Nothing left owed\. Otherwise record that it paid none of them\.$/);
    expect(writes).toEqual(nothing);
  });

  it("MUTATION: records nothing when another writer changed the card refund first, and the 80.00 slice when none did", async () => {
    const lost = harness({ answered: false, row: open(), claims: 0 });
    await expect(paidThis()).rejects.toMatchObject({ status: 409 });
    expect([lost.plans, lost.raised]).toEqual([[], []]); // the transaction takes the answer and its audit entry back with it
    const won = harness({ answered: false, row: open() });
    await paidThis();
    expect(won.plans).toEqual([[{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }]]);
    expect([won.raised, won.questions]).toEqual([[], []]);
  });
});

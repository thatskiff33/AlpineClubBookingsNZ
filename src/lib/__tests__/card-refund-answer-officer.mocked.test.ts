/**
 * ALP-1203 (`INV-PAY-190`): an officer's answer about a hand-made Stripe refund and its Undo, over a payment kept in memory: who may be
 * asked about, what an Undo puts back, and that a claim lost to another writer refuses the whole of it. The same doors on PostgreSQL,
 * with the journal and the runner: `card-refund-dashboard-answer-journal.realdb.test.ts` and `card-refund-part-repaid.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doors = vi.hoisted(() => ({ listed: vi.fn(), send: vi.fn(async () => undefined) }));
vi.mock("@/lib/card-refund-answer-settlement", async (original) => ({
  ...((await original()) as typeof import("@/lib/card-refund-answer-settlement")),
  listPaymentRefunds: doors.listed,
  sendAnsweredRows: doors.send,
}));

import { ANSWER_STRIPE_UNREADABLE } from "@/lib/card-refund-answer-settlement";
import { CLOSED_MATCH_NOT_CLOSABLE_AGAIN } from "@/lib/card-refund-closed-match-undo";
import { answerDashboardRefund, undoDashboardRefundAnswer } from "@/lib/card-refund-dashboard-answer-officer";
import { DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING } from "@/lib/card-refund-dead-row";
import { refundsToCheckIn, refundsToCheckSentence, releasedByAnswersAbout, STRIPE_MAY_HAVE_REFUNDED_BEFORE } from "@/lib/card-refund-hold-refunds";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";

const RAISED = new Date("2026-06-20T00:00:00.000Z");
const MADE = new Date("2026-06-20T00:10:00.000Z");
const OWED = 8_000;
const HAND = 5_000;
const REST = OWED - HAND;

type Rec = Record<string, unknown>;
const slice = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents, ...over });
const whole = { paymentTransactionId: "txn-1", amountCents: OWED, stripeKey: "whole" };
const row = (over: Rec = {}): Rec => ({
  id: "A", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: 5, nextRetryAt: null, amountCents: OWED, allocationPlan: [slice(OWED)],
  idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey("mod-A"), stripeKeyPrefix: "modify_dates_refund_mod-A", bookingId: "booking-1", paymentId: "pay-1",
  paymentIntentId: "pi_1", paymentTransactionId: null, lastError: null, createdAt: RAISED, updatedAt: RAISED, processingStartedAt: null, succeededAt: null, ...over,
});
const refund = (stripeRefundId: string, amountCents: number, over: Rec = {}): Rec => ({ paymentId: "pay-1", paymentTransactionId: "txn-1", stripeRefundId, amountCents, status: "succeeded", createdAt: MADE, stripeCreatedAt: MADE, ...over });
const said = (stripeRefundId: string, over: Rec = {}): Rec => ({
  id: `answer-${stripeRefundId}`, paymentId: "pay-1", paymentTransactionId: "txn-1", stripeRefundId, amountCents: HAND, answered: true, source: "officer", paymentRecoveryOperationId: "A", sliceIndex: null, ...over,
});
const listing = (id: string, amount: number, over: Rec = {}) => ({ id, amount, status: "succeeded", created: MADE.getTime() / 1000, metadata: {}, paymentTransactionId: "txn-1", ...over });

/** The payment in memory: what a write changes, the next read sees. `lost`: whose guarded writes find their row changed. */
function payment(rows: Rec[], refunds: Rec[], answers: Rec[] = []) {
  const lost: { rows: boolean; answerAbout?: string } = { rows: false };
  const audits: Rec[] = [];
  const byId = (id: unknown) => rows.find((each) => each.id === id) ?? null;
  const read = async () => ({
    id: "pay-1", bookingId: "booking-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: HAND, additionalAmountCents: 0, additionalPaymentStatus: null,
    _count: { transactions: 1 }, transactions: [],
    booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
    recoveryOperations: rows.map((each) => ({ ...each })), refunds, dashboardRefundAnswers: answers.filter((each) => !each.undoneAt),
  });
  const tx = {
    paymentRecoveryOperation: {
      findMany: vi.fn(async () => rows.map((each) => ({ ...each }))),
      findUnique: vi.fn(async ({ where }: { where: Rec }) => { const found = byId(where.id); return found && { ...found }; }),
      updateMany: vi.fn(async ({ where, data }: { where: Rec; data: Rec }) => {
        if (lost.rows) return { count: 0 };
        Object.assign(byId(where.id)!, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
        return { count: 1 };
      }),
      create: vi.fn(async ({ data }: { data: Rec }) => { rows.push(row({ ...data, id: `raised-${rows.length}` })); return { id: rows.at(-1)!.id }; }),
    },
    cardRefundDashboardAnswer: {
      findMany: vi.fn(async ({ where }: { where: Rec }) => answers.filter((each) => (where.undoneAt !== null || !each.undoneAt) && (where.stripeRefundId === undefined || each.stripeRefundId === where.stripeRefundId) && (where.answered === undefined || each.answered === where.answered))),
      create: vi.fn(async ({ data }: { data: Rec }) => { answers.push({ id: `new-${answers.length}`, sliceIndex: null, paymentRecoveryOperationId: null, ...data }); return { id: `new-${answers.length}` }; }),
      updateMany: vi.fn(async ({ where, data }: { where: Rec; data: Rec }) => {
        if (lost.answerAbout !== undefined && where.stripeRefundId === lost.answerAbout) return { count: 0 };
        const found = answers.filter((each) => !each.undoneAt && (each.id === where.id || each.stripeRefundId === where.stripeRefundId));
        for (const each of found) Object.assign(each, data);
        return { count: found.length };
      }),
      count: vi.fn(async () => 0),
    },
    payment: { findUnique: vi.fn(read), findUniqueOrThrow: vi.fn(read) },
    manualRefundTask: { findMany: vi.fn(async () => []) },
    bookingEvent: { findFirst: vi.fn(async () => null) },
    // No migration history: every refund counts as new.
    $queryRaw: vi.fn(async () => [{ present: false }]),
    memberMoneyEvent: { findUnique: vi.fn(async () => null) },
    paymentRefund: { findUnique: vi.fn(async ({ where }: { where: Rec }) => refunds.find((each) => each.stripeRefundId === where.stripeRefundId) ?? null), findMany: vi.fn(async () => []) },
    paymentTransaction: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    auditLog: { findMany: vi.fn(async (): Promise<Rec[]> => []), create: vi.fn(async ({ data }: { data: Rec }) => { audits.push(data); return {}; }) },
    $executeRaw: vi.fn(async () => 1),
  };
  vi.spyOn(prisma.paymentRecoveryOperation, "findUnique").mockResolvedValue({ paymentId: "pay-1", payment: { recoveryOperations: rows } } as never);
  vi.spyOn(prisma, "$transaction").mockImplementation(((run: (client: object) => Promise<unknown>) => run(tx)) as never);
  return { tx, rows, answers, audits, lost };
}

const answer = (over: Partial<Parameters<typeof answerDashboardRefund>[0]> = {}) =>
  answerDashboardRefund({ operationId: "A", stripeRefundId: "re_x", actingMemberId: "officer", expectedOwedCents: 0, paysNone: false, ...over });
const undo = (over: Partial<Parameters<typeof undoDashboardRefundAnswer>[0]> = {}) =>
  undoDashboardRefundAnswer({ operationId: "A", stripeRefundId: "re_x", answerId: "answer-re_x", actingMemberId: "officer", ...over });

beforeEach(() => {
  vi.restoreAllMocks();
  doors.listed.mockReset().mockResolvedValue([listing("re_x", HAND)]);
  doors.send.mockClear();
});

describe("answering about a refund a hold names and nobody was asked about", () => {
  // Still on its attempts, so a refund of its exact amount is recorded and nothing is sent. It counts on the debt already, which owes nothing.
  const trying = () => row({ status: "PENDING", attempts: 1, nextRetryAt: RAISED });
  const exact = (over: Rec = {}) => refund("re_x", OWED, over);

  it("records the answer as its first, with its mark on the debt, and audits who gave it", async () => {
    const { rows, answers, audits } = payment([trying()], [exact()]);
    doors.listed.mockResolvedValue([listing("re_x", OWED)]);
    expect(await answer()).toMatchObject([{ operationId: "A", kind: "marked", sendCents: 0 }]);
    expect(rows[0]!.allocationPlan).toEqual([slice(OWED, { madeRefundId: "re_x" })]);
    expect(answers).toMatchObject([{ stripeRefundId: "re_x", amountCents: OWED, answered: true, source: "officer", paymentRecoveryOperationId: "A", sliceIndex: 0 }]);
    expect(audits).toMatchObject([{ action: "booking-payment.card-refund.dashboard-answer" }]);
  });

  it.each<[string, Rec[] | null, Rec[], Rec[], string]>([
    ["Stripe cannot say who made it", null, [exact()], [], ANSWER_STRIPE_UNREADABLE],
    ["the app made it", [listing("re_x", OWED, { metadata: { reason: "modify_dates_refund" } })], [exact()], [], "not waiting for an answer"],
    ["Stripe does not list it", [], [exact()], [], "not waiting for an answer"],
    ["it is on another payment", [listing("re_x", OWED)], [exact({ paymentId: "pay-2" })], [], "not waiting for an answer"],
    ["it is on no known charge", [listing("re_x", OWED)], [exact({ paymentTransactionId: null })], [], "not waiting for an answer"],
    ["it failed", [listing("re_x", OWED)], [exact({ status: "failed" })], [], "not waiting for an answer"],
    ["its question is on another payment", [listing("re_x", OWED)], [exact()], [said("re_x", { answered: false, paymentId: "pay-2" })], "not waiting for an answer"],
  ])("refuses and writes nothing where %s", async (_name, listed, refunds, answers, words) => {
    const { audits, tx } = payment([trying()], refunds, answers);
    doors.listed.mockResolvedValue(listed);
    await expect(answer()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(words) });
    expect(audits).toEqual([]);
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect(tx.cardRefundDashboardAnswer.create).not.toHaveBeenCalled();
    expect(doors.send).not.toHaveBeenCalled();
  });

  it("refuses where the card refund answered from went before or while the payment was locked", async () => {
    const { tx } = payment([trying()], [exact()]);
    doors.listed.mockResolvedValue([listing("re_x", OWED)]);
    tx.paymentRecoveryOperation.findUnique.mockResolvedValue(null);
    await expect(answer()).rejects.toMatchObject({ status: 409 });
    doors.listed.mockClear();
    vi.mocked(prisma.paymentRecoveryOperation.findUnique).mockResolvedValue(null);
    await expect(answer()).rejects.toMatchObject({ status: 409 });
    expect(doors.listed).not.toHaveBeenCalled();
  });

  it("refuses the same answer again where it settles nothing", async () => {
    const { audits } = payment([row({ allocationPlan: [slice(REST), slice(HAND, { madeRefundId: "re_x" })] })], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    await expect(answer({ expectedOwedCents: REST })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already has an answer") });
    expect(audits).toEqual([]);
  });
});

describe("undoing an answer that cut a card refund", () => {
  const piece = (cents: number, over: object = {}) => slice(cents, { cutFrom: [whole], ...over });
  const cut = (over: Rec = {}) => row({ allocationPlan: [piece(REST), piece(HAND, { madeRefundId: "re_x" })], ...over });

  it("puts the whole back as it was first asked for, and leaves the refund an open question", async () => {
    const { rows, answers } = payment([cut()], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    await undo();
    expect(rows[0]!.allocationPlan).toEqual([slice(OWED)]);
    expect(answers).toMatchObject([{ id: "answer-re_x", undoneAt: expect.any(Date) }, { stripeRefundId: "re_x", answered: false, source: "undo" }]);
  });

  it("holds it again where the app was about to send the rest, and keeps the warning of an earlier try", async () => {
    const { rows } = payment([cut({ status: "PENDING", attempts: 0, nextRetryAt: RAISED, lastError: `${releasedByAnswersAbout(["re_x"])} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` })], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    await undo();
    expect(rows[0]).toMatchObject({ status: "FAILED", allocationPlan: [slice(OWED)] });
    expect(refundsToCheckIn(rows[0]!.lastError as string)).toEqual(["re_x"]);
    expect(rows[0]!.lastError).toContain(STRIPE_MAY_HAVE_REFUNDED_BEFORE);
  });

  it("is refused while Stripe cannot say whether a stopped try sent the rest, and asks Stripe only where one was cut", async () => {
    const { rows } = payment([cut()], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    doors.listed.mockResolvedValue(null);
    await expect(undo()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("could not be read") });
    expect(rows[0]!.allocationPlan).toEqual(cut().allocationPlan);
    doors.listed.mockClear();
    payment([row({ allocationPlan: [slice(OWED, { madeRefundId: "re_x" })] })], [refund("re_x", OWED)], [said("re_x", { amountCents: OWED, sliceIndex: 0 })]);
    await undo();
    expect(doors.listed).not.toHaveBeenCalled();
  });

  it("is refused where the row was tried and stopped again after Stripe was asked", async () => {
    const { rows, audits } = payment([cut()], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    doors.listed.mockImplementation(async () => { rows[0] = { ...rows[0], updatedAt: new Date(MADE.getTime() + 1) }; return []; });
    await expect(undo()).rejects.toMatchObject({ status: 409, message: DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING });
    expect(rows[0]!.allocationPlan).toEqual(cut().allocationPlan);
    expect(audits).toEqual([]);
  });

  describe("another refund's piece of the same card refund moves", () => {
    // $80.00 cut by two hand-made refunds of $20.00 and $50.00; undoing the first folds its $20.00 into the rest.
    const twice = () => payment(
      [row({ allocationPlan: [piece(1_000), piece(2_000, { madeRefundId: "re_x" }), piece(HAND, { madeRefundId: "re_y" })] })],
      [refund("re_x", 2_000), refund("re_y", HAND)],
      [said("re_x", { amountCents: 2_000, sliceIndex: 1 }), said("re_y", { sliceIndex: 2 })],
    );

    it("and its answer follows it", async () => {
      const { rows, answers } = twice();
      await undo();
      const plan = rows[0]!.allocationPlan as { amountCents: number; madeRefundId?: string }[];
      expect(plan.map(({ amountCents, madeRefundId }) => [amountCents, madeRefundId])).toEqual([[REST, undefined], [HAND, "re_y"]]);
      expect(answers.find((each) => each.stripeRefundId === "re_y")).toMatchObject({ sliceIndex: 1, answered: true });
    });

    it("and where that answer was changed by someone else, the Undo is refused", async () => {
      const { lost, audits } = twice();
      lost.answerAbout = "re_y";
      await expect(undo()).rejects.toMatchObject({ status: 409 });
      expect(audits).toEqual([]);
    });
  });

  describe("on a closed card refund whose other hand-made refund Stripe has refused since", () => {
    // Its answer is no longer live, its mark stays: no $50.00 has gone back to the card, so nothing the app sent stops the Undo.
    const refusedSince = (status: string, ...raised: Rec[]) => payment(
      [cut({ status: "SUCCEEDED", succeededAt: MADE, allocationPlan: [piece(REST, { madeRefundId: "re_x" }), piece(HAND, { madeRefundId: "re_y" })] }), ...raised],
      [refund("re_x", REST), refund("re_y", HAND, { status })],
      [said("re_x", { amountCents: REST, sliceIndex: 0 }), said("re_y", { sliceIndex: 1, undoneAt: MADE })],
    );

    it("goes ahead, and owes only what the undone answer had paid", async () => {
      const { rows } = refusedSince("canceled");
      await undo();
      expect(rows[0]!.allocationPlan).toMatchObject([{ amountCents: REST, owedAgain: true }, { amountCents: HAND, madeRefundId: "re_y" }]);
      expect(rows[1]).toMatchObject({ amountCents: REST });
    });

    it("says that refund is why it cannot, where the app owes it on a row of its own", async () => {
      refusedSince("failed", row({ id: "B", idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_y"), amountCents: HAND, allocationPlan: [slice(HAND, { madeByOperationId: "A" })] }));
      await expect(undo()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(CLOSED_MATCH_NOT_CLOSABLE_AGAIN) });
    });
  });

  it("is refused where another writer took the row first", async () => {
    const { lost, answers } = payment([cut()], [refund("re_x", HAND)], [said("re_x", { sliceIndex: 1 })]);
    lost.rows = true;
    await expect(undo()).rejects.toMatchObject({ status: 409 });
    expect(answers).toMatchObject([{ id: "answer-re_x", answered: true }]);
  });
});

describe("undoing an answer that only put a card refund back in the queue", () => {
  const queued = (over: Rec = {}) => row({ status: "PENDING", attempts: 0, nextRetryAt: RAISED, lastError: releasedByAnswersAbout(["re_x"]), ...over });
  const goodwill = (over: Rec = {}) => {
    const memory = payment([queued(over)], [refund("re_x", HAND)], [said("re_x", { paymentRecoveryOperationId: null })]);
    memory.tx.auditLog.findMany.mockResolvedValue([{ entityId: "A", metadata: { releasedByStripeRefundIds: ["re_x"] } }]);
    return memory;
  };

  it("holds it again whole on the refund, whose place the figures decide again", async () => {
    const { rows, answers } = goodwill();
    await undo();
    expect(rows[0]).toMatchObject({ status: "FAILED", allocationPlan: [slice(OWED)] });
    expect(rows[0]!.lastError).toContain(refundsToCheckSentence(["re_x"]));
    expect(answers[1]).toMatchObject({ answered: false, source: "automatic" });
  });

  it("is refused while the app is sending it, and where the runner took it or it went since it was read", async () => {
    goodwill({ status: "PROCESSING" });
    await expect(undo()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("being sent") });
    goodwill().lost.rows = true;
    await expect(undo()).rejects.toMatchObject({ status: 409 });
    goodwill().tx.paymentRecoveryOperation.findUnique.mockResolvedValue(null);
    await expect(undo()).rejects.toMatchObject({ status: 409 });
  });
});

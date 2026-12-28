import { describe, expect, it, vi } from "vitest";
import { failedAfterAnswer, readFailedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";

/**
 * ALP-1203 (INV-PAY-190): what is owed again when a hand-made refund fails after an officer said what it repaid. The rows it is
 * then owed on are proved with the journal and census in `card-refund-dashboard-answer-journal.realdb.test.ts`.
 */
const X = "re_X";
/** The refund that failed, as Stripe made it. */
const failed = (amountCents = 5_000) => ({ stripeRefundId: X, paymentTransactionId: "charge-1", amountCents });
const cutFrom = [{ paymentTransactionId: "charge-1", amountCents: 8_000, stripeKey: "key" }];
const marked = (amountCents = 5_000, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeRefundId: X, cutFrom, ...over });
const HELD = "Stripe refund to check: re_Y. Held.";
const row = (allocationPlan: unknown, over: object = {}) => ({ id: "debt", status: "SUCCEEDED", attempts: 0, lastError: null, allocationPlan, ...over });
const stopped = { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS };
const answer = (over: object = {}) => [{ stripeRefundId: X, answered: true, source: "officer" as const, paymentRecoveryOperationId: "debt" as string | null, sliceIndex: null, ...over }];

describe("a hand-made refund that fails after its answer", () => {
  it.each([
    ["nobody answered", []],
    ["the question is open", answer({ answered: false, paymentRecoveryOperationId: null })],
    ["an officer said it repaid none", answer({ paymentRecoveryOperationId: null })],
    ["the app matched it by itself", answer({ source: "automatic" })],
    ["the answer is about another refund", answer({ stripeRefundId: "re_other" })],
  ])("is decided as before where %s", (_when, answers) => {
    expect(failedAfterAnswer([row([marked()])], answers, failed())).toBeNull();
  });

  it.each([
    ["its row closed", {}],
    ["its row is queued", { status: "PENDING" }],
    ["its row is being sent", { status: "PROCESSING" }],
    ["its row stopped trying to send the rest", stopped],
  ])("owes its own cents on a row of its own where %s", (_when, over) => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 3_000, cutFrom }, marked()], over)], answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt" },
    ] });
  });

  it("keeps each debt's share where it paid two card refunds, even when the officer named the second", () => {
    const rows = [row([marked(8_000)], { id: "first" }), row([marked(2_000)])];
    expect(failedAfterAnswer(rows, answer(), failed(10_000))).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "first" },
      { paymentTransactionId: "charge-1", amountCents: 2_000, madeByOperationId: "debt" },
    ] });
  });

  it("keeps separate slices of one debt on their charges and leaves unrelated or sent slices alone", () => {
    const rows = [row([
      marked(6_000),
      marked(2_000, { paymentTransactionId: "charge-2" }),
      marked(3_000, { madeRefundId: "re_app" }),
      { paymentTransactionId: "charge-2", amountCents: 4_000 },
    ]), row([marked(1_000)], { id: "other" })];
    expect(failedAfterAnswer(rows, answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 6_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-1", amountCents: 1_000, madeByOperationId: "other" },
    ] });
  });

  it("gives two debts of one charge and amount a key each", () => {
    expect(failedAfterAnswer([row([marked()], { id: "first" }), row([marked()])], answer(), failed())).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "first" },
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", stripeKeySuffix: "refused1" },
    ] });
  });

  it("leaves the slice to its own row where that row still waits for an officer", () => {
    expect(failedAfterAnswer([row([marked()], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "its-slice" });
    expect(failedAfterAnswer([row([marked(8_000, { cutFrom: undefined })], stopped)], answer(), failed())).toEqual({ owes: "its-slice" });
  });

  it("owes nothing new where it had paid nothing: an open row still owes it all, a closed one needed none of it", () => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 8_000 }], { ...stopped, lastError: HELD })], answer(), failed())).toEqual({ owes: "named-row", operationId: "debt" });
    expect(failedAfterAnswer([row(null)], answer(), failed())).toEqual({ owes: "nothing" });
  });

  // The card refund it named was closed by a bank payment before the answer, so no slice is marked with it.
  describe("on a card refund that had closed before the answer", () => {
    const counted = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, countedAtClose: X, ...over });
    const owed = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt", ...over });

    it("MUTATION: owes again what the close counted it as paying, whatever refund is marked there since", () => {
      const bank = { paymentTransactionId: "charge-1", amountCents: 2_000 };
      expect(failedAfterAnswer([row([counted(5_000), bank])], answer(), failed())).toEqual({ owes: "own-row", slices: [owed(5_000)] });
      expect(failedAfterAnswer([row([counted(5_000, { madeRefundId: "re_late" }), bank])], answer(), failed())).toEqual({ owes: "own-row", slices: [owed(5_000)] });
    });

    it("MUTATION: owes once a slice that names it both ways, and adds what it is marked on elsewhere", () => {
      const rows = [row([marked(3_000)], { id: "other" }), row([counted(4_000), counted(1_000, { madeRefundId: X })])];
      expect(failedAfterAnswer(rows, answer(), failed(8_000))).toEqual({ owes: "own-row", slices: [owed(3_000, { madeByOperationId: "other" }), owed(1_000), owed(4_000)] });
    });

    it("owes nothing for what the close counted another refund as paying, or a row the officer did not name", () => {
      expect(failedAfterAnswer([row([counted(5_000, { countedAtClose: "re_other" })])], answer(), failed())).toEqual({ owes: "nothing" });
      expect(failedAfterAnswer([row([counted(5_000)], { id: "other" }), row(null)], answer(), failed())).toEqual({ owes: "nothing" });
    });

    it("MUTATION: owes again what nothing explains of a close that names no refund, and never more than the refund was", () => {
      expect(failedAfterAnswer([row(null)], answer(), failed(), 4_000)).toEqual({ owes: "own-row", slices: [owed(4_000)] });
      expect(failedAfterAnswer([row(null)], answer(), failed(), 7_000)).toEqual({ owes: "own-row", slices: [owed(5_000)] });
      expect(failedAfterAnswer([row([marked(3_000)], { id: "other" }), row(null)], answer(), failed(), 7_000)).toEqual({ owes: "own-row", slices: [owed(3_000, { madeByOperationId: "other" }), owed(2_000)] });
    });
  });
});

describe("what the failed-later writer reads for it", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
  // $90.00 owed on a payment that was replaced, which keeps no plan. A bank payment of $20.00 closed it: $70.00 had been refunded by hand.
  const closedRow = (over: object = {}) => ({
    id: "debt", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("charge-1", "pi_1"), stripeKeyPrefix: null, paymentTransactionId: "charge-1",
    status: "SUCCEEDED", attempts: 5, lastError: null, amountCents: 9_000, allocationPlan: null, bookingId: "b-1", paymentId: "pay-1", createdAt: at(0), succeededAt: at(20), ...over,
  });
  const close = { createdAt: at(20), amountCents: 2_000, raisedAmountCents: 2_000 };
  const recorded = (stripeRefundId: string, amountCents: number, status = "succeeded") => ({ stripeRefundId, paymentTransactionId: "charge-1", amountCents, status, createdAt: at(10), stripeCreatedAt: at(10) });
  const reads = async ({ rows = [closedRow()], refunds = [recorded(X, 7_000, "failed")], answers = answer(), closes = [close] }: { rows?: object[]; refunds?: object[]; answers?: ReturnType<typeof answer>; closes?: object[] } = {}) => {
    const tx = {
      paymentRecoveryOperation: { findMany: vi.fn(async () => rows) },
      paymentRefund: { findMany: vi.fn(async () => refunds) },
      manualRefundTask: { findMany: vi.fn(async () => closes.map((each) => ({ ...each, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("debt", { xeroRefundNote: "now" }) }))) },
      cardRefundDashboardAnswer: { findMany: vi.fn(async () => []) },
    };
    const owed = await readFailedAfterAnswer(tx as never, { id: "pay-1", status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0 }, answers, failed(7_000));
    return { owed, tx };
  };
  const owes = (amountCents: number) => ({ owes: "own-row", slices: [{ paymentTransactionId: "charge-1", amountCents, madeByOperationId: "debt" }] });

  it("MUTATION: a card refund closed without a plan owes again what the bank did not pay", async () => {
    expect((await reads()).owed).toEqual(owes(7_000));
  });

  it("MUTATION: the failed refund takes nothing off its own, though its row still says it went out", async () => {
    expect((await reads({ refunds: [recorded(X, 7_000)] })).owed).toEqual(owes(7_000));
  });

  it("MUTATION: another refund an officer named it for still pays its share there, and one that has failed does not", async () => {
    const both = [...answer(), ...answer({ stripeRefundId: "re_Y" })];
    const withY = async (cents: number, status?: string) => (await reads({ answers: both, refunds: [recorded(X, 7_000, "failed"), recorded("re_Y", cents, status)] })).owed;
    expect(await withY(4_000)).toEqual(owes(3_000));
    expect(await withY(9_000)).toEqual({ owes: "nothing" });
    expect(await withY(4_000, "failed")).toEqual(owes(7_000));
  });

  it("MUTATION: what the club kept is not owed", async () => {
    expect((await reads({ closes: [{ ...close, raisedAmountCents: 5_000 }] })).owed).toEqual(owes(4_000));
  });

  it("reads nothing where no officer named a debt, and nothing more where that debt is still open", async () => {
    const none = await reads({ answers: [] });
    expect([none.owed, none.tx.paymentRecoveryOperation.findMany.mock.calls.length]).toEqual([null, 0]);
    const open = await reads({ rows: [closedRow({ status: "FAILED" })] });
    expect([open.owed, open.tx.paymentRefund.findMany.mock.calls.length]).toEqual([{ owes: "named-row", operationId: "debt" }, 0]);
  });

  it("MUTATION: is null once a row owes the failure", async () => {
    const raised = { ...closedRow({ id: "raised", status: "FAILED", type: "REFUND_BOOKING_MODIFICATION" }), idempotencyKey: buildCardRefundFailedLaterRecoveryKey(X), allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 7_000 }] };
    expect((await reads({ rows: [closedRow(), raised] })).owed).toBeNull();
  });
});

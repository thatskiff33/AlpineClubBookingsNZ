import { describe, expect, it } from "vitest";
import { failedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";

/**
 * ALP-1203 (INV-PAY-190): what is owed again when a hand-made refund fails after an officer said what it repaid. The rows it is
 * then owed on are proved with the journal and census in `card-refund-dashboard-answer-journal.realdb.test.ts`.
 */
const X = "re_X";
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
    expect(failedAfterAnswer([row([marked()])], answers, X)).toBeNull();
  });

  it.each([
    ["its row closed", {}],
    ["its row is queued", { status: "PENDING" }],
    ["its row is being sent", { status: "PROCESSING" }],
    ["its row stopped trying to send the rest", stopped],
  ])("owes its own cents on a row of its own where %s", (_when, over) => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 3_000, cutFrom }, marked()], over)], answer(), X)).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt" },
    ] });
  });

  it("keeps each debt's share where it paid two card refunds, even when the officer named the second", () => {
    const rows = [row([marked(8_000)], { id: "first" }), row([marked(2_000)])];
    expect(failedAfterAnswer(rows, answer(), X)).toEqual({ owes: "own-row", slices: [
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
    expect(failedAfterAnswer(rows, answer(), X)).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 6_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt" },
      { paymentTransactionId: "charge-1", amountCents: 1_000, madeByOperationId: "other" },
    ] });
  });

  it("gives two debts of one charge and amount a key each", () => {
    expect(failedAfterAnswer([row([marked()], { id: "first" }), row([marked()])], answer(), X)).toEqual({ owes: "own-row", slices: [
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "first" },
      { paymentTransactionId: "charge-1", amountCents: 5_000, madeByOperationId: "debt", stripeKeySuffix: "refused1" },
    ] });
  });

  it("leaves the slice to its own row where that row still waits for an officer", () => {
    expect(failedAfterAnswer([row([marked()], { ...stopped, lastError: HELD })], answer(), X)).toEqual({ owes: "its-slice" });
    expect(failedAfterAnswer([row([marked(8_000, { cutFrom: undefined })], stopped)], answer(), X)).toEqual({ owes: "its-slice" });
  });

  it("owes nothing new where it had paid nothing: an open row still owes it all, a closed one needed none of it", () => {
    expect(failedAfterAnswer([row([{ paymentTransactionId: "charge-1", amountCents: 8_000 }], { ...stopped, lastError: HELD })], answer(), X)).toEqual({ owes: "named-row", operationId: "debt" });
    expect(failedAfterAnswer([row(null)], answer(), X)).toEqual({ owes: "nothing" });
  });
});

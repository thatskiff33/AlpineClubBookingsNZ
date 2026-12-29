import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CLUB_FORMAT_TEST as format } from "@/lib/__tests__/support/club-format-fixture";
import { restByItsRow, restNotUndoable } from "@/lib/card-refund-answer-undo";
import { appSentCents, landsOn, otherPiecesOfCut, planPaidBy, planToCut, planWithoutRefund, slicesPaidBy, type CutRow } from "@/lib/card-refund-part-repaid";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

const slice = (amountCents: number, paymentTransactionId = "txn-1"): RefundAllocationSlice => ({ amountCents, paymentTransactionId });
const row = (allocationPlan: unknown, over: Partial<CutRow> = {}): CutRow => ({
  id: "A", bookingId: "booking-1", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "payment_recovery_modification_refund_A",
  stripeKeyPrefix: "modify_dates_refund_A", amountCents: 8_000, paymentTransactionId: null, allocationPlan, ...over,
});
const paid = (stripeRefundId: string, cents: number, paymentTransactionId = "txn-1") => ({ stripeRefundId, cents, paymentTransactionId });
const options = { madeByHand: new Set(["re_x"]), format };
function answered(allocationPlan: RefundAllocationSlice[], over: object = {}) {
  return { ...row(allocationPlan), allocationPlan: allocationPlan as unknown as Prisma.JsonArray, status: "FAILED", attempts: 5, lastError: refundsToCheckSentence(["re_z"]), ...over } as PaymentRecoveryOperation;
}

describe("cut and fold boundary decisions (INV-PAY-190)", () => {
  it("does not invent a plan for a missing charge, malformed plan or ordinary planless row", () => {
    for (const allocationPlan of [null, [], { invalid: true }]) {
      expect(planToCut(row(allocationPlan))).toBeNull();
      expect(planPaidBy(row(allocationPlan), [paid("re_x", 5_000)])).toBeNull();
      expect(landsOn(row(allocationPlan), [paid("re_x", 5_000)], () => true)).toBe(false);
    }
    expect(planToCut(row(null, { type: "REFUND_SUPERSEDED_PAYMENT" }))).toBeNull();
  });

  it("folds a cut superseded bare-key request back to its original absent plan", () => {
    const original = row(null, { type: "REFUND_SUPERSEDED_PAYMENT", paymentTransactionId: "txn-1", idempotencyKey: "bare-request", stripeKeyPrefix: null });
    const cut = planPaidBy(original, [paid("re_x", 5_000)])!;
    expect(cut[0].cutFrom).toEqual([{ paymentTransactionId: "txn-1", amountCents: 8_000, stripeKey: "bare-request" }]);
    expect(planWithoutRefund({ ...original, allocationPlan: cut }, "re_x")).toEqual({ plan: null, owed: [slice(8_000)] });
  });

  it("prefers an exact slice on the refund's own charge over an earlier equal slice", () => {
    const original = row([slice(4_000, "other"), slice(4_000)]);
    const cut = planPaidBy(original, [paid("re_x", 4_000)])!;
    expect(cut).toEqual([slice(4_000, "other"), { ...slice(4_000), madeRefundId: "re_x" }]);
    expect(slicesPaidBy(cut, "re_x")).toEqual([{ sliceIndex: 1, slice: cut[1] }]);
    expect(otherPiecesOfCut(cut, "re_x")).toEqual([]);
  });

  it("evaluates a later refund's landing against the plan left by the earlier one", () => {
    const original = row([slice(3_000), { ...slice(5_000, "txn-2"), failedRefundIds: ["re_failed"] }]);
    expect(landsOn(original, [paid("re_x", 3_000)], (each) => Boolean(each.failedRefundIds?.length))).toBe(false);
    expect(landsOn(original, [paid("re_x", 3_000), paid("re_y", 1_000)], (each) => Boolean(each.failedRefundIds?.length))).toBe(true);
  });

  it("ignores a refund absent from a cut plan, and strips own evidence when a whole mark is undone", () => {
    const marked = { ...slice(8_000), madeRefundId: "re_x", ownRefundIds: ["re_own"] };
    expect(planWithoutRefund(row([marked]), "re_other")).toEqual({ plan: [marked], owed: [] });
    expect(planWithoutRefund(row([marked]), "re_x")).toEqual({ plan: [slice(8_000)], owed: [slice(8_000)] });
    expect(slicesPaidBy(null, "re_x")).toEqual([]);
    expect(appSentCents({ amountCents: 1_000, allocationPlan: [marked] }, new Set(["re_x"]))).toBe(0);
  });
});

describe("Undo reads only the rest that may really have been sent", () => {
  const cut = planPaidBy(row([slice(8_000)]), [paid("re_x", 5_000)])!;

  it("does not ask Stripe about rest explicitly owed again", () => {
    const reopened = cut.map((each) => each.madeRefundId ? each : { ...each, owedAgain: true as const });
    expect(restByItsRow(answered(reopened), "re_x", options)).toEqual({ refusal: null, askStripe: [] });
    expect(restNotUndoable(answered(reopened), "re_x", { ...options, listed: null })).toBeNull();
  });

  it("asks Stripe about just the unmarked remainder of an exhausted row", () => {
    expect(restByItsRow(answered(cut), "re_x", options)).toEqual({ refusal: null, askStripe: [cut[0]] });
  });

  it("does not mistake another charge, another key or another hand-made refund for a sent rest", () => {
    const operation = answered(cut);
    const rest = cut[0];
    const own = { id: "re_rest", amount: 3_000, status: "succeeded" as const, paymentTransactionId: "txn-1", metadata: { ...cardRefundOperationRefundMetadata(operation), refundSliceKey: refundSliceStripeIdempotencyKey("modify_dates_refund_A", rest) } };
    expect(restNotUndoable(operation, "re_x", { ...options, listed: [own] })).toContain("$30.00 has already gone");
    for (const unrelated of [{ ...own, paymentTransactionId: "other-charge" }, { ...own, metadata: { ...own.metadata, refundSliceKey: "other-key" } }, { ...own, status: "failed" as const }]) {
      expect(restNotUndoable(operation, "re_x", { ...options, listed: [unrelated] })).toBeNull();
    }
    expect(restNotUndoable(operation, "re_x", { ...options, madeByHand: new Set(["re_x", "re_rest"]), listed: [own] })).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { appSentCents, landsOn, planPaidBy, planWithoutRefund, slicesPaidBy, type CutRow } from "@/lib/card-refund-part-repaid";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { parseRefundAllocationPlan, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * ALP-1203 (INV-PAY-190): how a held slice is cut where a hand-made refund paid part of it, the key each piece stands on, and how an
 * Undo puts the slice back. What is then sent, on real PostgreSQL, is `card-refund-part-repaid.realdb.test.ts`.
 */
const PREFIX = "modify_dates_refund_edit-1";
const row = (plan: RefundAllocationSlice[] | null, over: Partial<CutRow> = {}): CutRow => ({
  id: "row-1", type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: "row-key-1", stripeKeyPrefix: PREFIX, bookingId: "booking-1",
  amountCents: (plan ?? []).reduce((sum, slice) => sum + slice.amountCents, 0), allocationPlan: plan, paymentTransactionId: null, ...over,
});
const owes = (amountCents: number, paymentTransactionId = "charge-1"): RefundAllocationSlice => ({ paymentTransactionId, amountCents });
const repaid = (stripeRefundId: string, cents: number, paymentTransactionId = "charge-1") => ({ stripeRefundId, paymentTransactionId, cents });
const keys = (plan: RefundAllocationSlice[]) => plan.map((slice) => refundSliceStripeIdempotencyKey(PREFIX, slice));
const eighty = { paymentTransactionId: "charge-1", amountCents: 8_000, stripeKey: `${PREFIX}_charge-1_8000` };

describe("a slice part paid by a hand-made refund (INV-PAY-190)", () => {
  it("keeps the rest in the slice's place, on the key its own cents build, and puts the paid piece at the end", () => {
    const plan = planPaidBy(row([owes(8_000), owes(2_000, "charge-2")]), [repaid("re_X", 5_000, "charge-2")])!;
    // $50.00: the whole $20.00 slice first, then $30.00 of the $80.00 one.
    expect(plan.map((slice) => [slice.paymentTransactionId, slice.amountCents, slice.madeRefundId ?? null])).toEqual([
      ["charge-1", 5_000, null], ["charge-2", 2_000, "re_X"], ["charge-2", 3_000, "re_X"],
    ]);
    expect(keys(plan)[0]).toBe(`${PREFIX}_charge-1_5000`);
    expect(plan[0]!.cutFrom).toEqual([eighty]);
  });

  it("cuts $50.00 out of $80.00 and leaves $30.00 on `..._3000`", () => {
    const plan = planPaidBy(row([owes(8_000)]), [repaid("re_X", 5_000, "charge-2")])!;
    expect(plan).toEqual([
      { paymentTransactionId: "charge-1", amountCents: 3_000, cutFrom: [eighty] },
      { paymentTransactionId: "charge-2", amountCents: 5_000, madeRefundId: "re_X", cutFrom: [eighty] },
    ]);
    expect(keys(plan)).toEqual([`${PREFIX}_charge-1_3000`, `${PREFIX}_charge-2_5000`]);
    expect(parseRefundAllocationPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it("$40.00 of $80.00 on one charge: the hand-paid piece moves to the next key, never the rest", () => {
    const plan = planPaidBy(row([owes(8_000)]), [repaid("re_X", 4_000)])!;
    expect(plan.map((slice) => [slice.amountCents, slice.stripeKeySuffix ?? null, slice.madeRefundId ?? null])).toEqual([[4_000, null, null], [4_000, "refused1", "re_X"]]);
  });

  it("the rest moves only where a request of the row's own stands on its key, sent or still to be", () => {
    for (const own of [{ ...owes(3_000), madeRefundId: "re_own" }, owes(3_000)]) {
      const plan = planPaidBy(row([owes(8_000), own]), [repaid("re_X", 5_000, "charge-2")])!;
      // $50.00 pays the unmade $30.00 slice first where there is one, so only the made one leaves a $30.00 rest.
      expect(plan[0]).toMatchObject("madeRefundId" in own ? { amountCents: 3_000, stripeKeySuffix: "refused1" } : { amountCents: 6_000 });
      expect(new Set(keys(plan)).size).toBe(plan.length);
    }
  });

  it("an exact match on the same charge is marked in place, as an automatic match is", () => {
    expect(planPaidBy(row([owes(8_000), owes(5_000)]), [repaid("re_X", 5_000)])).toEqual([owes(8_000), { ...owes(5_000), madeRefundId: "re_X" }]);
  });

  it("the whole debt paid on another charge moves there and remembers its own", () => {
    const plan = planPaidBy(row([owes(8_000)]), [repaid("re_X", 8_000, "charge-2")])!;
    expect(plan).toEqual([{ paymentTransactionId: "charge-2", amountCents: 8_000, madeRefundId: "re_X", cutFrom: [eighty] }]);
  });

  it("never pays more of a slice than it owes, and never one already paid or owed elsewhere", () => {
    expect(planPaidBy(row([{ ...owes(8_000), madeRefundId: "re_own" }, { ...owes(2_000), owedAgain: true }]), [repaid("re_X", 9_000)])).toEqual([
      { ...owes(8_000), madeRefundId: "re_own" }, { ...owes(2_000), owedAgain: true },
    ]);
    expect(planPaidBy(row([owes(8_000)]), [repaid("re_X", 10_000)])!.reduce((sum, slice) => sum + slice.amountCents, 0)).toBe(8_000);
  });

  it("a superseded payment's refund that keeps no plan is cut from its bare key; any other row with no plan is not cut", () => {
    const superseded = row(null, { type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "bare-key", amountCents: 8_000, paymentTransactionId: "charge-1" });
    const plan = planPaidBy(superseded, [repaid("re_X", 5_000, "charge-2")])!;
    expect(plan[0]).toEqual({ paymentTransactionId: "charge-1", amountCents: 3_000, cutFrom: [{ paymentTransactionId: "charge-1", amountCents: 8_000, stripeKey: "bare-key" }] });
    expect(planWithoutRefund({ ...superseded, allocationPlan: plan }, "re_X")).toEqual({ plan: null, owed: [expect.objectContaining({ amountCents: superseded.amountCents })] });
    const paidOnItsCharge = planPaidBy(superseded, [repaid("re_X", 8_000)])!;
    expect(planWithoutRefund({ ...superseded, allocationPlan: paidOnItsCharge }, "re_X")).toEqual({ plan: null, owed: [expect.objectContaining({ amountCents: superseded.amountCents })] });
    expect(planPaidBy(row(null, { amountCents: 8_000 }), [repaid("re_X", 5_000)])).toBeNull();
  });

  it("a slice this rejects is found before anything is written", () => {
    const resends = (slice: RefundAllocationSlice) => slice.failedRefundIds !== undefined;
    expect(landsOn(row([{ ...owes(8_000), failedRefundIds: ["re_F"] }]), [repaid("re_X", 5_000)], resends)).toBe(true);
    expect(landsOn(row([owes(5_000), { ...owes(8_000), failedRefundIds: ["re_F"] }]), [repaid("re_X", 5_000)], resends)).toBe(false);
  });
});

describe("undoing it (INV-PAY-190)", () => {
  it.each([[[owes(8_000)]], [[{ ...owes(8_000), stripeKeySuffix: "refused2", failedRefundIds: ["re_F"] }, owes(2_000, "charge-2")]]])("puts the slice and its key back as they were", (plan) => {
    const cut = planPaidBy(row(plan), [repaid("re_X", 5_000, "charge-3")])!;
    expect(planWithoutRefund({ ...row(plan), allocationPlan: cut }, "re_X")).toEqual({ plan, owed: plan });
  });

  // X pays the $60.00 slice whole from another charge. Then $60.00 is what Y leaves of the $70.00 slice, or what Y pays of it.
  it.each([
    ["the rest", "charge-1", repaid("re_Y", 1_000, "charge-4")],
    ["the hand-paid piece", "charge-2", repaid("re_Y", 6_000)],
  ])("%s never takes a key another slice stood on before it was cut, so an Undo leaves no two on one", (_piece, second, y) => {
    const start = row([owes(6_000), owes(7_000, second)]);
    const cut = planPaidBy(start, [repaid("re_X", 6_000, "charge-3"), y])!;
    const left = planWithoutRefund({ ...start, allocationPlan: cut }, "re_X").plan!;
    expect(left[0]).toEqual(owes(6_000));
    expect(new Set(keys(left)).size).toBe(left.length);
    // Undoing both puts back what was there.
    expect(planWithoutRefund({ ...start, allocationPlan: left }, "re_Y").plan).toEqual(start.allocationPlan);
  });

  it("nor does the rest an Undo makes larger", () => {
    // Z paid all of the $60.00 slice, then X and Y part of the $70.00 one. Undoing X leaves $60.00 of that.
    const start = row([owes(6_000), owes(7_000)]);
    const cut = planPaidBy(start, [repaid("re_Z", 6_000, "charge-3"), repaid("re_X", 2_000, "charge-4"), repaid("re_Y", 1_000, "charge-4")])!;
    const withoutX = planWithoutRefund({ ...start, allocationPlan: cut }, "re_X").plan!;
    expect(withoutX.find((slice) => !slice.madeRefundId)!.amountCents).toBe(6_000);
    const left = planWithoutRefund({ ...start, allocationPlan: withoutX }, "re_Z").plan!;
    expect(new Set(keys(left)).size).toBe(left.length);
  });

  it("two refunds pay one slice: undoing either leaves the other's piece, and undoing both restores the slice", () => {
    const start = row([owes(8_000)]);
    const cut = planPaidBy(start, [repaid("re_X", 5_000, "charge-2"), repaid("re_Y", 2_000)])!;
    expect(cut.map((slice) => [slice.amountCents, slice.madeRefundId ?? null])).toEqual([[1_000, null], [5_000, "re_X"], [2_000, "re_Y"]]);
    const withoutX = planWithoutRefund({ ...start, allocationPlan: cut }, "re_X").plan!;
    expect(withoutX.map((slice) => [slice.paymentTransactionId, slice.amountCents, slice.madeRefundId ?? null])).toEqual([["charge-1", 6_000, null], ["charge-1", 2_000, "re_Y"]]);
    expect(withoutX.reduce((sum, slice) => sum + slice.amountCents, 0)).toBe(8_000);
    // The $30.00 left after X alone is asked for again under the very key it had then.
    expect(keys(planWithoutRefund({ ...start, allocationPlan: cut }, "re_Y").plan!)[0]).toBe(`${PREFIX}_charge-1_3000`);
    expect(planWithoutRefund({ ...start, allocationPlan: withoutX }, "re_Y")).toEqual({ plan: [owes(8_000)], owed: [owes(8_000)] });
  });

  it("two refunds pay the whole slice between them: undoing one owes its cents again on the slice's own charge", () => {
    const start = row([owes(8_000)]);
    const cut = planPaidBy(start, [repaid("re_X", 5_000, "charge-2"), repaid("re_Y", 3_000, "charge-2")])!;
    expect(cut.every((slice) => slice.madeRefundId)).toBe(true);
    const left = planWithoutRefund({ ...start, allocationPlan: cut }, "re_X").plan!;
    expect(left.filter((slice) => !slice.madeRefundId).map((slice) => [slice.paymentTransactionId, slice.amountCents])).toEqual([["charge-1", 5_000]]);
  });

  it("only takes the mark off a slice that was never cut", () => {
    expect(planWithoutRefund(row([{ ...owes(8_000), madeRefundId: "re_X" }]), "re_X")).toEqual({ plan: [owes(8_000)], owed: [owes(8_000)] });
  });
});

describe("what the app itself sends (INV-PAY-190)", () => {
  it("is the row's amount less what a person sent by hand; an automatic match changes nothing", () => {
    const plan = planPaidBy(row([owes(8_000)]), [repaid("re_X", 5_000)])!;
    expect(appSentCents({ amountCents: 8_000, allocationPlan: plan }, new Set(["re_X"]))).toBe(3_000);
    expect(appSentCents({ amountCents: 8_000, allocationPlan: plan }, new Set())).toBe(8_000);
    expect(appSentCents({ amountCents: 8_000, allocationPlan: null }, new Set(["re_X"]))).toBe(8_000);
    expect(slicesPaidBy(plan, "re_X")).toMatchObject([{ sliceIndex: 1, slice: { amountCents: 5_000 } }]);
  });
});

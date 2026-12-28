import { describe, expect, it } from "vitest";
import { failedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { planPaidBy, planWithoutRefund } from "@/lib/card-refund-part-repaid";
import { centsMade, centsOnDebts, debtsLeft, debtsOfRaisedRow, slicesOwingAgain, type RaisedDebt } from "@/lib/card-refund-raised-debts";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/** ALP-1203 (INV-PAY-190): one hand-made refund had paid several card refunds and failed, so one row owes them all again. */
const X = "re_X";
const slice = (amountCents: number, over: Partial<RefundAllocationSlice> = {}): RefundAllocationSlice => ({ paymentTransactionId: "charge-1", amountCents, ...over });
const paidByX = (amountCents: number) => slice(amountCents, { madeRefundId: X });
const row = (id: string, plan: RefundAllocationSlice[], idempotencyKey = `row-key-${id}`) =>
  ({ id, idempotencyKey, amountCents: plan.reduce((sum, each) => sum + each.amountCents, 0), allocationPlan: plan });
const raisedFor = (refundId: string, plan: RefundAllocationSlice[], id = `raised-${refundId}`) => row(id, plan, buildCardRefundFailedLaterRecoveryKey(refundId));

describe("which slices of the raised row owe one card refund's debt again", () => {
  const first = row("first", [paidByX(8_000)]);
  const second = row("second", [paidByX(2_000)]);

  it("are the ones that name its row, whichever comes first", () => {
    const [ofFirst, ofSecond] = [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })];
    expect(slicesOwingAgain(raisedFor(X, [ofFirst, ofSecond]), second, X, 0)).toEqual([1]);
    expect(slicesOwingAgain(raisedFor(X, [ofSecond, ofFirst]), second, X, 0)).toEqual([0]);
  });

  it("are told apart by their place where the refund had paid two equal slices of one row", () => {
    const twice = row("twice", [slice(1_000), paidByX(2_000), { ...paidByX(2_000), stripeKeySuffix: "refused1" }]);
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "twice" }), slice(2_000, { madeByOperationId: "twice", stripeKeySuffix: "refused1" })]);
    expect(slicesOwingAgain(raised, twice, X, 1)).toEqual([1]);
    expect(slicesOwingAgain(raised, twice, X, 2)).toEqual([2]);
  });

  it("are every piece of a slice an answer has cut since", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second" })]);
    const cut = planPaidBy({ ...raised, type: "REFUND_BOOKING_MODIFICATION", stripeKeyPrefix: "raised", bookingId: "b-1", paymentTransactionId: null }, [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-2", cents: 5_000 }])!;
    // The $20.00 slice is paid whole and $30.00 of the $80.00 one, whose piece goes to the end.
    expect(cut.map(({ amountCents, madeRefundId, madeByOperationId }) => [amountCents, madeRefundId ?? null, madeByOperationId])).toEqual([
      [5_000, null, "first"], [2_000, "re_Y", "second"], [3_000, "re_Y", "first"],
    ]);
    expect(slicesOwingAgain({ ...raised, allocationPlan: cut }, first, X, 0)).toEqual([0, 2]);
    expect(slicesOwingAgain({ ...raised, allocationPlan: cut }, second, X, 0)).toEqual([1]);
  });

  it("are the first where the row names no maker, as one raised before a refund could pay several did", () => {
    expect(slicesOwingAgain(raisedFor(X, [slice(8_000)]), second, X, 0)).toEqual([0]);
  });
});

it("two equal debts raised together stay two through a cut across both and its Undo", () => {
  const paid = [paidByX(4_000)];
  const debt = (id: string) => ({ id, status: "SUCCEEDED", attempts: 0, lastError: null, allocationPlan: paid });
  const answers = [{ stripeRefundId: X, answered: true, source: "officer" as const, paymentRecoveryOperationId: "one", sliceIndex: 0 }];
  const raised = failedAfterAnswer([debt("one"), debt("two")], answers, X);
  if (raised?.owes !== "own-row") throw new Error("It owes both again on a row of its own.");
  const cutRow = { ...raisedFor(X, raised.slices), type: "REFUND_BOOKING_MODIFICATION" as const, stripeKeyPrefix: null, bookingId: "b-1", paymentTransactionId: null };
  const cut = planPaidBy(cutRow, [{ stripeRefundId: "re_Y", paymentTransactionId: "charge-2", cents: 6_000 }])!;
  const undone = planWithoutRefund({ ...cutRow, allocationPlan: cut }, "re_Y")!.plan!;
  expect(undone.map(({ amountCents, madeByOperationId, madeRefundId }) => [amountCents, madeByOperationId, madeRefundId])).toEqual([[4_000, "one", undefined], [4_000, "two", undefined]]);
});

describe("the debts a row owes and the rows each came through", () => {
  const debtsOf = (of: ReturnType<typeof row>, rows: Array<ReturnType<typeof row>>) => debtsOfRaisedRow(of, { rows: [...rows, of], payment: undefined });

  it("each follows its own chain where the refund that paid them again failed too", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first", madeRefundId: "re_Z" }), slice(2_000, { madeByOperationId: "second", madeRefundId: "re_Z" })]);
    const again = raisedFor("re_Z", [slice(8_000, { madeByOperationId: raised.id }), slice(2_000, { madeByOperationId: raised.id })]);
    expect(debtsOf(again, [row("first", [paidByX(8_000)]), row("second", [paidByX(2_000)]), raised])).toEqual([
      { amountCents: 8_000, makers: [raised.id, "first"] },
      { amountCents: 2_000, makers: [raised.id, "second"] },
    ]);
  });

  it("puts what was paid since first", () => {
    const raised = raisedFor(X, [slice(8_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "second", madeRefundId: "re_Z" })]);
    expect(debtsOf(raised, [row("first", [paidByX(8_000)]), row("second", [paidByX(2_000)])])).toEqual([
      { amountCents: 2_000, makers: ["second"], madeRefundId: "re_Z" },
      { amountCents: 8_000, makers: ["first"] },
    ]);
  });

  it("puts what moved on with a refund that failed too behind what is still paid, and before what is unpaid", () => {
    const raised = raisedFor(X, [slice(1_000, { madeByOperationId: "first" }), slice(2_000, { madeByOperationId: "first", madeRefundId: "re_Z" }), slice(4_000, { madeByOperationId: "first", madeRefundId: "re_Y" })]);
    const debts = debtsOf(raised, [row("first", [paidByX(7_000)]), raisedFor("re_Z", [slice(2_000, { madeByOperationId: raised.id })])]);
    expect(debts.map(({ amountCents, madeRefundId, moved }) => [amountCents, madeRefundId, moved])).toEqual([[4_000, "re_Y", undefined], [2_000, "re_Z", true], [1_000, undefined, undefined]]);
    expect(centsMade(debts)).toEqual({ paidCents: 4_000, movedCents: 2_000 });
  });

  it("ends where two rows name each other, and has no chain where no row made the refund", () => {
    const one = raisedFor("re_1", [slice(1_000, { madeByOperationId: "raised-re_2", madeRefundId: "re_2" })]);
    const two = raisedFor("re_2", [slice(1_000, { madeByOperationId: "raised-re_1", madeRefundId: "re_1" })]);
    expect(debtsOf(two, [one])[0]!.makers).toEqual(["raised-re_1", "raised-re_2"]);
    expect(debtsOf(raisedFor(X, [slice(1_000, { madeByOperationId: null })]), [])).toEqual([{ amountCents: 1_000, makers: [] }]);
    expect(debtsOf(row("edit", [slice(1_000), slice(2_000)]), [])).toEqual([{ amountCents: 3_000, makers: [] }]);
  });
});

describe("what falls on some of a row's debts", () => {
  const debts: RaisedDebt[] = [{ amountCents: 8_000, makers: ["first"] }, { amountCents: 2_000, makers: ["second"] }];
  const of = (maker: string) => (debt: RaisedDebt) => debt.makers[0] === maker;

  it("comes to the row's own figure over them all, from wherever it starts", () => {
    for (const [from, cents, first, second] of [[0, 10_000, 8_000, 2_000], [0, 5_000, 5_000, 0], [5_000, 5_000, 3_000, 2_000], [9_000, 1_000, 0, 1_000]] as const) {
      expect([centsOnDebts(debts, of("first"), from, cents), centsOnDebts(debts, of("second"), from, cents)]).toEqual([first, second]);
    }
    expect(centsOnDebts(debts, () => true, 9_000, 4_000)).toBe(4_000);
  });

  it("is the last of the cents on a part close's rest", () => {
    expect(debtsLeft(debts, 5_000)).toEqual([{ amountCents: 3_000, makers: ["first"] }, { amountCents: 2_000, makers: ["second"] }]);
    expect(debtsLeft(debts, 1_500)).toEqual([{ amountCents: 1_500, makers: ["second"] }]);
  });
});

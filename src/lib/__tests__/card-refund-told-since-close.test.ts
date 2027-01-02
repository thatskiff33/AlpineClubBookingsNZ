import { describe, expect, it } from "vitest";

import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { debtsUnpaidSinceClose, withRefundsNamedSinceClose } from "@/lib/card-refund-told-since-close";
import { cardRefundMadeForOperation, parseRefundAllocationPlan, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * ALP-1203 (`INV-PAY-190`): X was counted on a slice when a bank payment closed the row, then failed; an officer has named the row for Y.
 *
 * MUTATION PROOF. Each case names the guard it holds. The booking page and the appeal screens are proved in their own files.
 */
const CLOSED = new Date("2026-06-20T00:00:00.000Z");
const at = (hours: number) => new Date(CLOSED.getTime() + hours * 3_600_000);
const slice = (amountCents: number, over: Partial<RefundAllocationSlice> = {}): RefundAllocationSlice => ({ paymentTransactionId: "charge-1", amountCents, ...over });
const debt = (amountCents: number) => raisedDebtKey("row-key-closed", slice(amountCents));
const onX = (amountCents: number) => slice(amountCents, { countedAtClose: "re_X" });
const row = (id: string, plan: RefundAllocationSlice[], over: object = {}) => ({
  id, idempotencyKey: `row-key-${id}`, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", paymentTransactionId: null, attempts: 0, nextRetryAt: null, lastError: null,
  amountCents: plan.reduce((cents, each) => cents + each.amountCents, 0), allocationPlan: plan, createdAt: at(-48), succeededAt: CLOSED as Date | null, ...over,
});
const raisedFor = (refundId: string, plan: RefundAllocationSlice[]) =>
  row(`raised-${refundId}`, plan, { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refundId), status: "PENDING", attempts: 5, createdAt: at(24), succeededAt: null });
const refund = (stripeRefundId: string, amountCents: number, hours = 1, status = "succeeded") =>
  ({ stripeRefundId, amountCents, status, paymentTransactionId: "charge-1", createdAt: at(hours), stripeCreatedAt: at(hours) });
const X = refund("re_X", 7_000, -24, "failed");
const namedFor = (stripeRefundId: string, paymentRecoveryOperationId: string | null = "closed") => ({ stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId, sliceIndex: null });
const payment = (rows: object[], refunds: object[], answers: object[]) =>
  ({ status: "SUCCEEDED", amountCents: 50_000, refundedAmountCents: 0, recoveryOperations: rows, refunds, dashboardRefundAnswers: answers }) as unknown as CardRefundOwedPaymentRow;
/** What the closed row's plan says: each slice's cents and the refund it is counted on. */
const told = (rows: object[], refunds: object[], answers: object[]) =>
  (parseRefundAllocationPlan(withRefundsNamedSinceClose(payment(rows, refunds, answers)).recoveryOperations[0]!.allocationPlan) ?? [])
    .map(({ amountCents, countedAtClose }) => [amountCents, countedAtClose ?? null]);

describe("a card refund a bank payment closed, once the refund counted on it has failed", () => {
  it("MUTATION: shows the slice as paid by the refund an officer named the row for, and by no other", () => {
    const rows = [row("closed", [onX(7_000), slice(2_000)])];
    expect(told(rows, [X, refund("re_Y", 7_000)], [namedFor("re_Y")])).toEqual([[7_000, "re_Y"], [2_000, null]]);
    for (const answers of [[], [namedFor("re_Y", null)], [namedFor("re_Y", "op-other")]]) {
      expect(told(rows, [X, refund("re_Y", 7_000)], answers)).toEqual([[7_000, "re_X"], [2_000, null]]);
    }
    expect(told(rows, [X, refund("re_Y", 7_000, 1, "failed")], [namedFor("re_Y")])).toEqual([[7_000, "re_X"], [2_000, null]]);
  });

  // ALP-1347: the row raised for a failed refund names the debt of each slice that refund was marked on.
  it("MUTATION: what is owed again for a mark on one piece of a slice is not told as paying the other piece", () => {
    const whole = { cutFrom: [{ paymentTransactionId: "charge-1", amountCents: 9_000, stripeKey: "whole" }] };
    const closed = row("closed", [onX(4_000), slice(5_000, { madeRefundId: "re_H" })].map((each) => ({ ...each, ...whole })));
    const H = refund("re_H", 9_000, -24, "failed");
    const firstPiece = (amountCents: number, carriedDebt: string) => told([closed, raisedFor("re_H", [slice(amountCents, { madeByOperationId: "closed", carriedDebt })])], [X, H], [])[0];
    expect(firstPiece(5_000, "whole")).toEqual([4_000, "re_X"]);
    // What it owes of that debt beyond its mark is the other piece's.
    expect(firstPiece(9_000, "whole")).toEqual([4_000, "re_H"]);
  });

  it("MUTATION: nor does a mark whose debt is named take anything off what it owes of a debt it does not name", () => {
    const closed = row("closed", [slice(4_000, { countedAtClose: "re_H" }), slice(5_000, { madeRefundId: "re_H" })]);
    const H = refund("re_H", 9_000, -24, "failed");
    // The $40.00 is on the row raised for H already, so the refund an officer named since pays none of it.
    for (const named of [{ carriedDebt: debt(5_000) }, {}]) {
      const raised = raisedFor("re_H", [slice(5_000, { madeByOperationId: "closed", ...named }), slice(4_000, { madeByOperationId: "closed" })]);
      expect(told([closed, raised], [H, refund("re_Y", 4_000)], [namedFor("re_Y")])).toEqual([[4_000, "re_H"], [5_000, null]]);
    }
  });

  it("MUTATION: leaves the slice to the refund the close counted while that one stands", () => {
    expect(told([row("closed", [onX(7_000), slice(2_000)])], [{ ...X, status: "succeeded" }, refund("re_Y", 7_000)], [namedFor("re_Y")])).toEqual([[7_000, "re_X"], [2_000, null]]);
  });

  it("MUTATION: gives a refund of exactly a slice's cents that slice, whichever was made first", () => {
    const rows = [row("closed", [onX(5_000), onX(7_000)])];
    for (const [ofY, ofW] of [[1, 2], [2, 1]]) {
      expect(told(rows, [X, refund("re_Y", 7_000, ofY), refund("re_W", 5_000, ofW)], [namedFor("re_Y"), namedFor("re_W")])).toEqual([[5_000, "re_W"], [7_000, "re_Y"]]);
    }
  });

  it("MUTATION: gives it the slice on its own charge before an equal one on another, and names that debt first if it fails too", () => {
    const W = refund("re_W", 7_000, -24, "failed");
    const both = [onX(7_000), slice(7_000, { paymentTransactionId: "charge-2", countedAtClose: "re_W" })];
    for (const plan of [both, [...both].reverse()]) for (const paymentTransactionId of ["charge-1", "charge-2"]) {
      const rows = [row("closed", [slice(9_000, { countedAtClose: "re_V" }), ...plan, slice(1_000)])];
      const refunds = [X, W, refund("re_V", 9_000, -24, "failed")];
      const own = plan.findIndex((each) => each.paymentTransactionId === paymentTransactionId);
      const other = plan[1 - own]!;
      const Y = { ...refund("re_Y", 7_000), paymentTransactionId };
      expect(told(rows, [...refunds, Y], [namedFor("re_Y")])[own + 1]).toEqual([7_000, "re_Y"]);
      expect(debtsUnpaidSinceClose(payment(rows, [...refunds, { ...Y, status: "failed" }], [namedFor("re_Y")]), rows[0]! as never, "re_Y").map(({ carriedDebt }) => carriedDebt))
        .toEqual([raisedDebtKey("row-key-closed", plan[own]!), debt(9_000), raisedDebtKey("row-key-closed", other)]);
    }
    // One of another charge than any such slice still pays the one of its cents.
    expect(told([row("closed", [onX(9_000), onX(7_000)])], [X, { ...refund("re_Y", 7_000), paymentTransactionId: "charge-3" }], [namedFor("re_Y")])).toEqual([[9_000, "re_X"], [7_000, "re_Y"]]);
  });

  it("MUTATION: names first, when it fails, the debt it was told as paying: for what a mark left of it, on another charge, and beside a second refund", () => {
    const debtsOf = (rows: object[], refunds: object[], answers: object[]) =>
      debtsUnpaidSinceClose(payment(rows, refunds.map((each) => ((each as { stripeRefundId: string }).stripeRefundId === "re_Y" ? { ...each, status: "failed" } : each)), answers), rows[0]! as never, "re_Y");
    const both = [onX(7_000), onX(3_000)];
    for (const plan of [both, [...both].reverse()]) {
      const rows = [row("closed", [...plan, slice(1_000)])];
      const all = [X, refund("re_Y", 3_000, 1), refund("re_Z", 4_000, 2)];
      // It names the debt it was shown on, though the second one named may read as paying that one now.
      const answers = [namedFor("re_Y"), namedFor("re_Z")];
      expect(told(rows, all, answers)).toContainEqual([3_000, "re_Y"]);
      expect(debtsOf(rows, all, answers)[0]).toEqual({ amountCents: 3_000, carriedDebt: debt(3_000) });
      // $40 of a $70 refund is marked on another row, which leaves $30.
      const marked = [...rows, row("other", [slice(4_000, { madeRefundId: "re_Y" })])];
      expect(debtsOf(marked, [X, refund("re_Y", 7_000)], [namedFor("re_Y")])).toEqual([{ amountCents: 3_000, carriedDebt: debt(3_000) }, { amountCents: 7_000, carriedDebt: debt(7_000) }]);
      expect(debtsOf(rows, [X, { ...refund("re_Y", 3_000), paymentTransactionId: "charge-2" }], [namedFor("re_Y")])[0]).toEqual({ amountCents: 3_000, carriedDebt: debt(3_000) });
      // Of a debt it paid in part, what it did not pay comes last.
      const [paidPart, other] = plan.map((each) => raisedDebtKey("row-key-closed", each));
      expect(debtsOf(rows, [X, refund("re_Y", 2_000)], [namedFor("re_Y")])).toEqual([
        { amountCents: 2_000, carriedDebt: paidPart }, ...plan.map((each, index) => ({ amountCents: each.amountCents - (index === 0 ? 2_000 : 0), carriedDebt: [paidPart, other][index] })),
      ]);
      // The one the close counted it on is first of all, wherever it is on the plan and whatever else the refund paid.
      const counted = plan.map((each) => (each.amountCents === 3_000 ? { ...each, countedAtClose: "re_Y" } : each));
      expect(debtsOf([row("closed", counted)], [X, refund("re_Y", 10_000)], [namedFor("re_Y")])).toEqual([{ amountCents: 3_000, carriedDebt: debt(3_000) }, { amountCents: 7_000, carriedDebt: debt(7_000) }]);
    }
  });

  it("MUTATION: reads what it was told as paying from before the whole delivery, and names no cents a row owes already", () => {
    const W = refund("re_W", 3_000, -24, "failed");
    const plan = [slice(3_000, { countedAtClose: "re_W" }), onX(5_000)];
    const standing = [X, W, refund("re_Y", 4_000), refund("re_Z", 3_000, 2)];
    const answers = [namedFor("re_Y"), namedFor("re_Z")];
    const debtsOf = (refundId: string, raised: object[] = [], before = standing) => {
      const rows = [row("closed", plan), ...raised];
      const both = standing.map((each) => (["re_Y", "re_Z"].includes(each.stripeRefundId) ? { ...each, status: "failed" } : each));
      return debtsUnpaidSinceClose(payment(rows, both, answers), rows[0]! as never, refundId, payment([rows[0]!], before, answers));
    };
    expect(debtsOf("re_Y")).toEqual([[4_000, 5_000], [1_000, 5_000], [3_000, 3_000]].map(([amountCents, of]) => ({ amountCents, carriedDebt: debt(of!) })));
    // A failure already recorded, that nothing was decided for, still stood before it.
    expect(debtsOf("re_Y", [], standing.map((each) => (each.stripeRefundId === "re_Y" ? { ...each, status: "failed" } : each)))).toEqual(debtsOf("re_Y"));
    // Z's row names $20 of the $30 debt and $20 of the $50 one, so $30 of what Y paid is left to name.
    const ofZ = raisedFor("re_Z", [[2_000, 3_000], [2_000, 5_000]].map(([cents, of]) => slice(cents!, { madeByOperationId: "closed", carriedDebt: debt(of!) })));
    expect(debtsOf("re_Y", [ofZ])).toEqual([{ amountCents: 3_000, carriedDebt: debt(5_000) }, { amountCents: 1_000, carriedDebt: debt(3_000) }]);
  });

  it("MUTATION: names last a debt another refund named for the row was told as paying, or was counted on, as that one's own failure owes it", () => {
    const names = (plan: RefundAllocationSlice[], answers: object[]) => {
      // The whole of Y is marked on another row, so it paid nothing here.
      const rows = [row("closed", plan), row("other", [slice(9_000, { madeRefundId: "re_Y" })])];
      const refunds = (status: string) => [X, refund("re_Y", 9_000, 1, status), refund("re_Z", 3_000, 2, status)];
      return debtsUnpaidSinceClose(payment(rows, refunds("failed"), answers), rows[0]! as never, "re_Y", payment(rows, refunds("succeeded"), answers)).map(({ amountCents, carriedDebt }) => [amountCents, carriedDebt]);
    };
    const plans = [[onX(3_000), onX(7_000)], [slice(3_000, { countedAtClose: "re_Z" }), onX(7_000)]];
    for (const plan of plans) expect(names(plan, [namedFor("re_Y"), namedFor("re_Z")])).toEqual([[7_000, debt(7_000)], [3_000, debt(3_000)]]);
    // Not once its own failure has been decided, which releases its answer: what is left then is nobody's.
    for (const plan of plans) expect(names(plan, [namedFor("re_Y")])).toEqual([[3_000, debt(3_000)], [7_000, debt(7_000)]]);
    // Nor where an officer has said it paid another row: its failure owes nothing here.
    for (const plan of plans) expect(names(plan, [namedFor("re_Y"), namedFor("re_Z", "op-other")])).toEqual([[3_000, debt(3_000)], [7_000, debt(7_000)]]);
  });

  it("MUTATION: spends a refund once, across the row's slices and what is already marked with it", () => {
    const refunds = [X, refund("re_Y", 9_000)];
    expect(told([row("closed", [onX(5_000), onX(7_000)])], refunds, [namedFor("re_Y")])).toEqual([[5_000, "re_Y"], [3_000, "re_X"], [4_000, "re_Y"]]);
    // Nor is a slice paid twice over by two of them.
    expect(told([row("closed", [onX(8_000)])], [X, refund("re_W", 5_000), refund("re_Y", 5_000, 2)], [namedFor("re_W"), namedFor("re_Y")])).toEqual([[5_000, "re_W"], [3_000, "re_Y"]]);
    const elsewhere = row("other", [slice(6_000, { madeRefundId: "re_Y" })]);
    expect(told([row("closed", [onX(5_000), onX(7_000)]), elsewhere], refunds, [namedFor("re_Y")])).toEqual([[2_000, "re_X"], [7_000, "re_X"], [3_000, "re_Y"]]);
  });

  it("MUTATION: cuts a slice paid in part, each piece still told as the one debt", () => {
    const rows = [row("closed", [onX(9_000), slice(2_000)])];
    const plan = parseRefundAllocationPlan(withRefundsNamedSinceClose(payment(rows, [X, refund("re_Y", 8_000)], [namedFor("re_Y")])).recoveryOperations[0]!.allocationPlan)!;
    expect(plan.map(({ amountCents, countedAtClose }) => [amountCents, countedAtClose])).toEqual([[1_000, "re_X"], [2_000, undefined], [8_000, "re_Y"]]);
    const key = raisedDebtKey("row-key-closed", onX(9_000));
    expect(plan.map((each) => raisedDebtKey("row-key-closed", each) === key)).toEqual([true, false, true]);
  });

  it("MUTATION: keeps what the refund the close counted still pays of a slice it has too little left for", () => {
    const elsewhere = row("other", [slice(4_000, { madeRefundId: "re_X" })], { createdAt: at(-72) });
    const answers = [namedFor("re_X"), namedFor("re_Y")];
    const view = withRefundsNamedSinceClose(payment([row("closed", [onX(5_000)]), elsewhere], [{ ...X, status: "succeeded" }, refund("re_Y", 1_000)], answers));
    expect(parseRefundAllocationPlan(view.recoveryOperations[0]!.allocationPlan)!.map(({ amountCents, countedAtClose, owedAgain }) => [amountCents, countedAtClose, owedAgain ?? false]))
      .toEqual([[1_000, "re_X", true], [3_000, "re_X", false], [1_000, "re_Y", false]]);
    expect(cardRefundMadeForOperation(view, "closed").madeCents).toBe(4_000);
  });

  it("MUTATION: leaves out what the failed refund's own row owes of this row, and not what it owes of another", () => {
    const refunds = [X, refund("re_Y", 9_000)];
    const owing = (id: string) => raisedFor("re_X", [slice(1_000, { madeByOperationId: id })]);
    expect(told([row("closed", [onX(9_000)]), owing("closed")], refunds, [namedFor("re_Y")])).toEqual([[1_000, "re_X"], [8_000, "re_Y"]]);
    expect(told([row("closed", [onX(9_000)]), owing("op-other")], refunds, [namedFor("re_Y")])).toEqual([[9_000, "re_Y"]]);
    // It is traced to the first of the slices, and only once.
    expect(told([row("closed", [onX(1_000), onX(9_000)]), owing("closed")], refunds, [namedFor("re_Y")])).toEqual([[1_000, "re_X"], [9_000, "re_Y"]]);
  });

  it("MUTATION: what the failed refund owes for a slice it is marked on is not taken off the slice the close counted it on", () => {
    const rows = [row("closed", [slice(3_000, { madeRefundId: "re_X" }), onX(4_000), slice(2_000)]), raisedFor("re_X", [slice(3_000, { madeByOperationId: "closed" })])];
    expect(told(rows, [X, refund("re_Y", 4_000)], [namedFor("re_Y")])).toEqual([[3_000, null], [4_000, "re_Y"], [2_000, null]]);
  });

  it("MUTATION: touches no slice marked or owed again on its own row", () => {
    const refunds = [X, refund("re_Y", 7_000), refund("re_Z", 7_000, -24, "failed")];
    for (const own of [{ madeRefundId: "re_Z" }, { owedAgain: true as const }]) {
      expect(told([row("closed", [{ ...onX(7_000), ...own }, slice(2_000)])], refunds, [namedFor("re_Y")])).toEqual([[7_000, "re_X"], [2_000, null]]);
    }
  });

  describe("and the second refund has failed too", () => {
    const failed = (cents: number) => refund("re_Y", cents, 1, "failed");
    const owed = (cents: number, id = "closed") => raisedFor("re_Y", [slice(cents, { madeByOperationId: id })]);

    it("MUTATION: shows the slice as counted on it, so the debt is told by the row raised for it", () => {
      expect(told([row("closed", [onX(7_000), slice(2_000)]), owed(7_000)], [X, failed(7_000)], [])).toEqual([[7_000, "re_Y"], [2_000, null]]);
      expect(told([row("closed", [onX(7_000), slice(2_000)]), owed(7_000, "op-other")], [X, failed(7_000)], [])).toEqual([[7_000, "re_X"], [2_000, null]]);
    });

    it("MUTATION: not where it was of exactly the slice the bank paid, nor where the plan already says what it paid", () => {
      expect(told([row("closed", [onX(7_000), slice(2_000)]), owed(2_000)], [X, failed(2_000)], [])).toEqual([[7_000, "re_X"], [2_000, null]]);
      // One another refund is marked on was not the bank's.
      expect(told([row("closed", [onX(7_000), slice(2_000, { madeRefundId: "re_Z" })]), owed(2_000)], [X, failed(2_000)], [])).toEqual([[5_000, "re_X"], [2_000, null], [2_000, "re_Y"]]);
      // Where its own row names the debt, that is the one, whatever the cents.
      expect(told([row("closed", [onX(7_000), slice(2_000)]), raisedFor("re_Y", [slice(2_000, { madeByOperationId: "closed", carriedDebt: debt(7_000) })])], [X, failed(2_000)], []))
        .toEqual([[5_000, "re_X"], [2_000, null], [2_000, "re_Y"]]);
      for (const own of [{ madeRefundId: "re_Y" }, { countedAtClose: "re_Y" }]) {
        expect(told([row("closed", [onX(7_000), slice(3_000, own)]), owed(3_000)], [X, failed(3_000)], [])[0]).toEqual([7_000, "re_X"]);
      }
    });
  });

  describe("and a raised row names which debt it owes", () => {
    const onW = (amountCents: number) => slice(amountCents, { countedAtClose: "re_W" });
    const raised = (id: string, ...debts: [number, number][]) => raisedFor(id, debts.map(([cents, of]) => slice(cents, { madeByOperationId: "closed", carriedDebt: debt(of) })));

    it("MUTATION: each lands on that debt before a standing refund lands on any", () => {
      const plan = row("closed", [onX(7_000), onW(2_000)]);
      const refunds = [X, refund("re_W", 2_000, -24, "failed"), refund("re_Y", 9_000, 1, "failed")];
      expect(told([plan, raised("re_Y", [7_000, 7_000], [2_000, 2_000])], refunds, [])).toEqual([[7_000, "re_Y"], [2_000, "re_Y"]]);
      expect(told([plan, raised("re_Y", [2_000, 2_000])], refunds, [])).toEqual([[7_000, "re_X"], [2_000, "re_Y"]]);
      expect(told([plan, raised("re_Y", [3_000, 7_000])], [...refunds, refund("re_Z", 7_000, 2)], [namedFor("re_Z")])).toEqual([[3_000, "re_Y"], [2_000, "re_Z"], [4_000, "re_Z"]]);
    });

    it("MUTATION: a refund the close counted on one debt owes that one there, and another where its row says so", () => {
      const refunds = [X, refund("re_W", 2_000, -24, "failed")];
      expect(told([row("closed", [onX(7_000), onW(2_000)]), raised("re_X", [7_000, 7_000], [1_500, 2_000])], refunds, [])).toEqual([[7_000, "re_X"], [500, "re_W"], [1_500, "re_X"]]);
    });

    it("MUTATION: neither lands on another debt that comes first in the plan", () => {
      const Y = refund("re_Y", 7_000);
      expect(told([row("closed", [onX(7_000), onX(2_000)]), raised("re_X", [2_000, 2_000])], [X, Y], [namedFor("re_Y")])).toEqual([[7_000, "re_Y"], [2_000, "re_X"]]);
      const W = refund("re_W", 2_000, -24, "failed");
      expect(told([row("closed", [onW(2_000), onX(7_000)]), raised("re_Y", [3_000, 7_000])], [X, W, { ...Y, status: "failed" }], [])).toEqual([[2_000, "re_W"], [4_000, "re_X"], [3_000, "re_Y"]]);
    });

    it("MUTATION: tells the writer the debts the close counted the refund on before any other nothing pays", () => {
      const refunds = [X, refund("re_W", 2_000, -24, "failed")];
      const rows = [row("closed", [onX(7_000), onW(2_000), slice(1_000)])];
      expect(debtsUnpaidSinceClose(payment(rows, refunds, []), rows[0]! as never, "re_W")).toEqual([{ amountCents: 2_000, carriedDebt: debt(2_000) }, { amountCents: 7_000, carriedDebt: debt(7_000) }]);
    });
  });

  it("MUTATION: an equal refund made in the row's own time, that the close did not count, does not hide the debt left unpaid", () => {
    const rows = [row("closed", [onX(7_000), slice(2_000)]), row("older", [slice(7_000)], { status: "FAILED", attempts: 5, createdAt: at(-72), succeededAt: null })];
    const refunds = [X, refund("re_E", 7_000, -12), refund("re_Y", 7_000, 1, "failed")];
    expect(debtsUnpaidSinceClose(payment(rows, refunds, [namedFor("re_Y")]), rows[0]! as never, "re_Y")).toEqual([{ amountCents: 7_000, carriedDebt: debt(7_000) }]);
    expect(told(rows, [X, refund("re_E", 7_000, -12), refund("re_Y", 7_000)], [namedFor("re_Y")])).toEqual([[7_000, "re_Y"], [2_000, null]]);
  });

  it("MUTATION: a piece whose refund failed takes no other refund, and one a standing refund pays is still filled by it", () => {
    const rows = [row("closed", [onX(9_500), slice(500)]), raisedFor("re_X", [slice(8_000, { madeByOperationId: "closed" })])];
    const older = row("older", [slice(1_500)], { status: "FAILED", attempts: 5, createdAt: at(-72), succeededAt: null });
    const Z = refund("re_Z", 1_500, -12);
    const failed = withRefundsNamedSinceClose(payment([...rows, raisedFor("re_Y", [slice(1_500, { madeByOperationId: "closed" })]), older], [X, Z, refund("re_Y", 1_500, 1, "failed")], []));
    expect([cardRefundMadeForOperation(failed, "older").madeCents, cardRefundMadeForOperation(failed, "closed").madeCents]).toEqual([1_500, 0]);
    const standing = withRefundsNamedSinceClose(payment([...rows, older], [X, Z, refund("re_Y", 1_500)], [namedFor("re_Y")]));
    expect([cardRefundMadeForOperation(standing, "older").madeCents, cardRefundMadeForOperation(standing, "closed").madeCents]).toEqual([1_500, 1_500]);
  });

  it("MUTATION: leaves the stored payment as it is, and gives back one with nothing to show", () => {
    const stored = payment([row("closed", [onX(9_000)]), raisedFor("re_X", [slice(1_000, { madeByOperationId: "closed" })])], [X, refund("re_Y", 8_000)], [namedFor("re_Y")]);
    const before = JSON.stringify(stored);
    withRefundsNamedSinceClose(stored);
    expect(JSON.stringify(stored)).toBe(before);
    const plain = payment([row("closed", [slice(9_000)])], [refund("re_Y", 9_000)], [namedFor("re_Y")]);
    expect(withRefundsNamedSinceClose(plain)).toEqual(plain);
  });
});

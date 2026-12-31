import { describe, expect, it } from "vitest";

import {
  dashboardRefundCandidates,
  debtCouldBePaidBy,
  decideDashboardRefunds,
  dashboardRefundsHolding,
  type DashboardDebtView,
  type DashboardRefundView,
  type LiveDashboardAnswer,
} from "@/lib/card-refund-dashboard-answer";

const CHARGE = "txn-charge";
const RAISED = Date.parse("2026-06-30T12:00:00.750Z");
const SECOND = Math.floor(RAISED / 1000);

function refund(over: Partial<DashboardRefundView> = {}): DashboardRefundView {
  return {
    id: "re_dash",
    amountCents: 4_000,
    createdSeconds: SECOND,
    outsideAppCounted: true,
    refused: false,
    ...over,
  };
}

function debt(over: Partial<DashboardDebtView> = {}): DashboardDebtView {
  return {
    operationId: "op-1",
    raisedAtMs: RAISED,
    amountCents: 4_000,
    slices: [{ index: 0, amountCents: 4_000, paymentTransactionId: CHARGE }],
    ...over,
  };
}

function decide(
  refunds: DashboardRefundView[],
  debts: DashboardDebtView[],
  existing: LiveDashboardAnswer[] = [],
  taken: string[] = [],
) {
  return decideDashboardRefunds({ chargeId: CHARGE, refunds, debts, existing, taken: new Set(taken) });
}

describe("one dashboard refund, one debt", () => {
  it("adopts the unmarked slice when the amounts match and the refund is not before the debt", () => {
    expect(decide([refund()], [debt()]).get("re_dash")).toEqual({ kind: "adopt", operationId: "op-1", sliceIndex: 0 });
    // The same whole second as the raise still counts: the hold's comparison, not a later instant.
    expect(decide([refund({ createdSeconds: SECOND })], [debt({ raisedAtMs: SECOND * 1000 + 999 })]).get("re_dash")).toEqual({
      kind: "adopt",
      operationId: "op-1",
      sliceIndex: 0,
    });
  });

  it("ignores a refund from before the debt, and it holds nobody", () => {
    const early = refund({ createdSeconds: SECOND - 1 });
    const decisions = decide([early], [debt()]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ignore" });
    expect(dashboardRefundsHolding([early], [debt()], decisions).size).toBe(0);
  });

  it("asks, and does not adopt, when the amount is not the slice's", () => {
    const partial = refund({ amountCents: 1_000 });
    const decisions = decide([partial], [debt()]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
    expect(dashboardRefundsHolding([partial], [debt()], decisions).get("op-1")).toEqual(["re_dash"]);
  });

  it("does not adopt a slice already marked, and still asks while the debt is in the window", () => {
    const marked = debt({ slices: [{ index: 0, amountCents: 4_000, paymentTransactionId: CHARGE, markedRefundId: "re_other" }] });
    expect(decide([refund()], [marked]).get("re_dash")).toEqual({ kind: "ask" });
  });

  it("ignores an app refund and a refused refund", () => {
    expect(decide([refund({ outsideAppCounted: false })], [debt()]).get("re_dash")).toEqual({ kind: "ignore" });
    expect(decide([refund({ refused: true, outsideAppCounted: false })], [debt()]).get("re_dash")).toEqual({ kind: "ignore" });
  });

  it("asks, and does not adopt, when the debt has no plan slices at all", () => {
    expect(decide([refund()], [debt({ slices: [] })]).get("re_dash")).toEqual({ kind: "ask" });
  });

  it("asks, and never adopts the whole debt, when a same-amount plan has no slice on this charge", () => {
    const offCharge = debt({ slices: [{ index: 0, amountCents: 4_000, paymentTransactionId: "child-key" }] });
    expect(decide([refund()], [offCharge]).get("re_dash")).toEqual({ kind: "ask" });
  });

  it("asks when an ordinary debt's slices are on another charge, and still holds both debts", () => {
    const elsewhere = debt({ operationId: "op-elsewhere", slices: [{ index: 0, amountCents: 4_000, paymentTransactionId: "txn-other" }] });
    const partial = debt({
      operationId: "op-partial",
      amountCents: 6_000,
      slices: [{ index: 0, amountCents: 2_000, paymentTransactionId: CHARGE }],
    });
    const rows = [refund()];
    const debts = [elsewhere, partial];
    const decisions = decide(rows, debts);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
    const holding = dashboardRefundsHolding(rows, debts, decisions);
    expect(holding.get("op-elsewhere")).toEqual(["re_dash"]);
    expect(holding.get("op-partial")).toEqual(["re_dash"]);
  });

  it("adopts the one slice of the matching amount and leaves the other", () => {
    const two = debt({
      amountCents: 6_000,
      slices: [
        { index: 0, amountCents: 2_000, paymentTransactionId: CHARGE },
        { index: 1, amountCents: 4_000, paymentTransactionId: CHARGE },
      ],
    });
    expect(decide([refund()], [two]).get("re_dash")).toEqual({ kind: "adopt", operationId: "op-1", sliceIndex: 1 });
  });
});

describe("several debts or refunds are never ordered into a match", () => {
  it("MUTATION: a debt of the amount is a question too where a raised row owes exactly that in several debts (ALP-1203)", () => {
    const slices = [3_000, 1_000].map((amountCents, index) => ({ index, amountCents, paymentTransactionId: CHARGE }));
    const raised = (over: Partial<DashboardDebtView> = {}) => debt({ operationId: "op-raised", slices, raisedForAPerson: true, ...over });
    const kind = (...more: DashboardDebtView[]) => decide([refund()], [debt(), ...more]).get("re_dash")?.kind;
    expect(kind(raised())).toBe("ask");
    // Not a row the app sends slice by slice, one raised since the refund, one of another amount or charge, or one partly paid.
    expect(kind(raised({ raisedForAPerson: undefined }))).toBe("adopt");
    expect(kind(raised({ raisedAtMs: RAISED + 5_000 }))).toBe("adopt");
    expect(kind(raised({ slices: [slices[0]!, { ...slices[1]!, amountCents: 2_000 }] }))).toBe("adopt");
    expect(kind(raised({ slices: slices.map((slice) => ({ ...slice, paymentTransactionId: "txn-other" })) }))).toBe("adopt");
    expect(kind(raised({ slices: [slices[0]!, { ...slices[1]!, markedRefundId: "re_other" }] }))).toBe("adopt");
    // A smaller refund, recorded or still a question, may pay the third debt first: two of the three then come to this one.
    const three = [3_000, 1_000, 500].map((amountCents, index) => ({ index, amountCents, paymentTransactionId: CHARGE }));
    expect(kind(raised({ slices: three }))).toBe("ask");
    expect(kind(raised({ slices: [2_500, 1_000, 500, 700].map((amountCents, index) => ({ index, amountCents, paymentTransactionId: CHARGE })) }))).toBe("ask");
    expect(decide([refund({ id: "re_small", amountCents: 500 }), refund()], [debt(), raised({ slices: three })]).get("re_dash")?.kind).toBe("ask");
    // A raised row of that one debt is matched as any other is.
    expect(decide([refund()], [debt({ raisedForAPerson: true })]).get("re_dash")?.kind).toBe("adopt");
  });

  it("two equal debts are a question, including when they were raised in the same second", () => {
    const first = debt({ operationId: "op-later-id", raisedAtMs: RAISED + 10 });
    const second = debt({ operationId: "op-earlier-id", raisedAtMs: RAISED });
    const decisions = decide([refund({ createdSeconds: SECOND + 1 })], [first, second]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
    const holding = dashboardRefundsHolding([refund({ createdSeconds: SECOND + 1 })], [first, second], decisions);
    expect(holding.get("op-later-id")).toEqual(["re_dash"]);
    expect(holding.get("op-earlier-id")).toEqual(["re_dash"]);
  });

  it("two equal refunds are not paired onto the one debt", () => {
    const first = refund({ id: "re_a" });
    const second = refund({ id: "re_b", createdSeconds: SECOND + 5 });
    const decisions = decide([first, second], [debt()]);
    expect(decisions.get("re_a")).toEqual({ kind: "ask" });
    expect(decisions.get("re_b")).toEqual({ kind: "ask" });
  });

  it("two slices of the same amount on one debt are a question", () => {
    const twins = debt({
      slices: [
        { index: 0, amountCents: 4_000, paymentTransactionId: CHARGE },
        { index: 1, amountCents: 4_000, paymentTransactionId: CHARGE },
      ],
    });
    expect(decide([refund()], [twins]).get("re_dash")).toEqual({ kind: "ask" });
  });

  it("a refund already answered is kept, and the other equal refund does not take that same debt", () => {
    const kept = refund({ id: "re_kept" });
    const open = refund({ id: "re_open" });
    const existing: LiveDashboardAnswer[] = [{ stripeRefundId: "re_kept", answered: true, operationId: "op-1", sliceIndex: 0 }];
    const decisions = decide([kept, open], [debt()], existing);
    expect(decisions.get("re_kept")).toEqual({ kind: "keep" });
    expect(decisions.get("re_open")).toEqual({ kind: "ask" });
  });

  it("an answer that a refund paid nothing does not take a debt away from another refund", () => {
    const existing: LiveDashboardAnswer[] = [{ stripeRefundId: "re_none", answered: true, operationId: null, sliceIndex: null }];
    expect(decide([refund()], [debt()], existing).get("re_dash")).toEqual({ kind: "adopt", operationId: "op-1", sliceIndex: 0 });
  });

  it("an open question stays a question even when it has since become the only match", () => {
    const existing: LiveDashboardAnswer[] = [{ stripeRefundId: "re_dash", answered: false, operationId: null, sliceIndex: null }];
    expect(decide([refund()], [debt()], existing).get("re_dash")).toEqual({ kind: "ask" });
  });

  it("a repeated id keeps the first decision", () => {
    const decisions = decide([refund({ amountCents: 1_000 }), refund()], [debt()]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
  });
});

describe("a refund already marked on a row of the payment (#5535)", () => {
  it("paid that row's debt: it answers no other, asks nothing and holds nobody", () => {
    const decisions = decide([refund()], [debt()], [], ["re_dash"]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ignore" });
    expect(dashboardRefundsHolding([refund()], [debt()], decisions).size).toBe(0);
  });

  it("does not contest another refund of the same amount", () => {
    const rows = [refund(), refund({ id: "re_open" })];
    expect(decide(rows, [debt()], [], ["re_dash"]).get("re_open")).toEqual({ kind: "adopt", operationId: "op-1", sliceIndex: 0 });
  });

  it("keeps its own answer, and a question already asked stays for an officer", () => {
    const answered: LiveDashboardAnswer[] = [{ stripeRefundId: "re_dash", answered: true, operationId: "op-1", sliceIndex: 0 }];
    expect(decide([refund()], [debt()], answered, ["re_dash"]).get("re_dash")).toEqual({ kind: "keep" });
    const asked: LiveDashboardAnswer[] = [{ stripeRefundId: "re_dash", answered: false, operationId: null, sliceIndex: null }];
    expect(decide([refund()], [debt()], asked, ["re_dash"]).get("re_dash")).toEqual({ kind: "ask" });
  });
});

describe("an adopt holds nobody", () => {
  it("does", () => {
    const rows = [refund()];
    const debts = [debt()];
    expect(dashboardRefundsHolding(rows, debts, decide(rows, debts)).size).toBe(0);
  });

  it("a question does not hold a debt raised after the refund", () => {
    const rows = [refund({ amountCents: 1_000 })];
    const early = debt({ operationId: "op-early" });
    const late = debt({ operationId: "op-late", raisedAtMs: (SECOND + 120) * 1000 });
    const decisions = decide(rows, [early, late]);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
    const holding = dashboardRefundsHolding(rows, [early, late], decisions);
    expect(holding.get("op-early")).toEqual(["re_dash"]);
    expect(holding.has("op-late")).toBe(false);
  });
});

describe("an answered refund does not contest another", () => {
  it("a recorded paid-none of the same amount still lets the open refund adopt the debt", () => {
    const paidNone = refund({ id: "re_none" });
    const open = refund({ id: "re_open" });
    const existing: LiveDashboardAnswer[] = [{ stripeRefundId: "re_none", answered: true, operationId: null, sliceIndex: null }];
    expect(decide([paidNone, open], [debt()], existing).get("re_open")).toEqual({
      kind: "adopt",
      operationId: "op-1",
      sliceIndex: 0,
    });
  });
});

// #5535: the row an Undo raises after the old one closed is newer than the refund it undid.
describe("a debt an Undo owes again", () => {
  const later = (owedSinceMs?: number) =>
    debt({ operationId: "op-again", raisedAtMs: RAISED + 86_400_000, slices: [{ index: 0, amountCents: 4_000, paymentTransactionId: CHARGE, ...(owedSinceMs === undefined ? {} : { owedSinceMs }) }] });

  it("MUTATION: can be answered with a refund made since it was first raised, though its row is newer, and with none made before", () => {
    for (const made of [refund(), refund({ id: "re_other" })]) {
      expect(debtCouldBePaidBy(later(RAISED), made)).toBe(true);
      expect(dashboardRefundCandidates(made, [later(RAISED)], CHARGE)).toEqual([{ operationId: "op-again", sliceIndex: 0 }]);
    }
    expect(debtCouldBePaidBy(later(), refund())).toBe(false);
    const afterRefund = (SECOND + 60) * 1000;
    expect(debtCouldBePaidBy(later(afterRefund), refund())).toBe(false);
    expect(dashboardRefundCandidates(refund(), [later(afterRefund), later()], CHARGE)).toEqual([]);
  });

  it("MUTATION: can be answered again with the refund whose match was undone, whatever its amount or time, but is never matched to it (ALP-1242)", () => {
    const owedAgain = { ...later((SECOND + 60) * 1000), undoneRefundId: "re_dash" };
    expect(debtCouldBePaidBy(owedAgain, refund({ amountCents: 10_000 }))).toBe(true);
    expect(debtCouldBePaidBy(owedAgain, refund({ id: "re_other" }))).toBe(false);
    expect(dashboardRefundCandidates(refund(), [owedAgain], CHARGE)).toEqual([]);
  });

  it("MUTATION: another refund of that amount is asked about while the undone one's question is open, never matched by itself", () => {
    const question = [{ stripeRefundId: "re_dash", answered: false, operationId: null, sliceIndex: null }] as unknown as LiveDashboardAnswer[];
    expect(decide([refund(), refund({ id: "re_other" })], [later(RAISED)], question).get("re_other")).toEqual({ kind: "ask" });
  });

  it("MUTATION: what a part close left of that debt is not the refund's, so its question is not asked there", () => {
    const rest = debt({ ...later(RAISED), slices: [{ index: 0, amountCents: 1_500, paymentTransactionId: CHARGE, owedSinceMs: RAISED }] });
    expect(debtCouldBePaidBy(rest, refund())).toBe(false);
  });

  it("MUTATION: only the slice the Undo owes again is a candidate on a newer debt", () => {
    const two = debt({ raisedAtMs: RAISED + 86_400_000, slices: [
      { index: 0, amountCents: 4_000, paymentTransactionId: CHARGE },
      { index: 1, amountCents: 4_000, paymentTransactionId: CHARGE, owedSinceMs: RAISED },
    ] });
    expect(dashboardRefundCandidates(refund(), [two], CHARGE)).toEqual([{ operationId: "op-1", sliceIndex: 1 }]);
  });

  it("MUTATION: its open question stays a question, so the app never matches it by itself again, and holds the debt", () => {
    const question = [{ stripeRefundId: "re_dash", answered: false, operationId: null, sliceIndex: null }] as unknown as LiveDashboardAnswer[];
    const decisions = decide([refund()], [later(RAISED)], question);
    expect(decisions.get("re_dash")).toEqual({ kind: "ask" });
    expect(dashboardRefundsHolding([refund()], [later(RAISED)], decisions).get("op-again")).toEqual(["re_dash"]);
  });
});

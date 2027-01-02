import { describe, expect, it } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  AppliedCreditReplanDivergedError,
  assertPlanKeepsCommittedSlices,
  fillLotsInOrder,
  freeCreditLots,
  planAppliedCreditAllocation,
  releaseNewestSlicesFirst,
  type AppliedCreditLot,
} from "@/lib/xero-applied-credit-plan";

type CreditLotRow = Parameters<typeof freeCreditLots>[0][number];

/**
 * #4220: the engine's free-credit arithmetic and the planner's fill, each one pure
 * function the engine and the early warning share (`INV-SSOT`).
 */

const lot = (id: string, amountCents: number, xeroCreditNoteId: string | null = null): CreditLotRow => ({ id, amountCents, type: "CANCELLATION_REFUND", xeroCreditNoteId, openingCreditBatchId: null, xeroCashCreditId: null });

describe("freeCreditLots (#4220)", () => {
  it("takes each lot's slices and its note's write-down, the write-down once per note, oldest lot first", () => {
    const { lots: free } = freeCreditLots(
      [lot("a", 5_000, "N"), lot("b", 4_000, "N"), lot("c", 3_000), lot("d", 2_000, "M")],
      new Map([["a", 1_000], ["d", 2_000]]),
      new Map([["N", 6_000]]),
    );
    // a: 5,000 - 1,000 slices = 4,000, all of it written down; b: the other 2,000 of N's write-down.
    expect(free).toEqual([
      { memberCreditId: "b", creditType: "CANCELLATION_REFUND", openingCredit: false, xeroCreditNoteId: "N", xeroCashCreditId: null, remainingCents: 2_000 },
      { memberCreditId: "c", creditType: "CANCELLATION_REFUND", openingCredit: false, xeroCreditNoteId: null, xeroCashCreditId: null, remainingCents: 3_000 },
    ]);
  });

  it("flags a lot an opening-credit batch posted, and no other (#4988)", () => {
    const opening: CreditLotRow = { id: "o", amountCents: 1_000, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, openingCreditBatchId: "batch", xeroCashCreditId: null };
    const { lots: free } = freeCreditLots([opening, lot("c", 500)], new Map(), new Map());
    expect(free.map((l) => [l.memberCreditId, l.openingCredit])).toEqual([["o", true], ["c", false]]);
  });

  it("takes an officer's deduction of backed credit once per document, oldest lot first, after its slices (#5204)", () => {
    const backed = (id: string, amountCents: number, xeroCashCreditId: string): CreditLotRow => ({ ...lot(id, amountCents), type: "ADMIN_ADJUSTMENT", xeroCashCreditId });
    const deducted = new Map([["P", 3_500]]);
    const { lots: free } = freeCreditLots(
      [backed("a", 2_000, "P"), backed("b", 4_000, "P"), backed("c", 1_000, "Q"), lot("d", 500)],
      new Map([["a", 500]]),
      new Map(),
      { deductedByCashCredit: deducted },
    );
    // a: 2,000 - 500 held = 1,500, all deducted; b: the other 2,000 of P's deduction. Q and the unbacked lot are untouched.
    expect(free.map((l) => [l.memberCreditId, l.remainingCents])).toEqual([["b", 2_000], ["c", 1_000], ["d", 500]]);
    expect(deducted.get("P")).toBe(3_500);
  });

  it("places a backed deduction on the same lot when one booking's held cents are set aside for its retry (#5204)", () => {
    const backed = (id: string, xeroCashCreditId: string): CreditLotRow => ({ ...lot(id, 5_000), type: "ADMIN_ADJUSTMENT", xeroCashCreditId });
    const lots = [backed("l1", "P"), backed("l2", "P")];
    const deducted = new Map([["P", 3_000]]);
    // Normally: l1's 5,000 are held by booking B, so the deduction lands on l2.
    const { lots: normal } = freeCreditLots(lots, new Map([["l1", 5_000]]), new Map(), { deductedByCashCredit: deducted });
    expect(normal.map((l) => [l.memberCreditId, l.remainingCents])).toEqual([["l2", 2_000]]);
    // B's retry sets its own slice aside: l1 is free to re-plan whole, and the deduction stays on l2.
    const { lots: retry } = freeCreditLots(lots, new Map(), new Map(), { deductedByCashCredit: deducted, setAsideByLotId: new Map([["l1", 5_000]]) });
    expect(retry.map((l) => [l.memberCreditId, l.remainingCents])).toEqual([["l1", 5_000], ["l2", 2_000]]);
  });

  // #5204 review: a noteless deduction took the member's own money; the lots it came from must not read free again.
  it("writes the member's unbacked lots down by their noteless deductions, oldest first, never a noted or backed lot", () => {
    const backed: CreditLotRow = { ...lot("p", 10_000), type: "ADMIN_ADJUSTMENT", xeroCashCreditId: "P" };
    const { lots: free } = freeCreditLots(
      [lot("old", 6_000), lot("noted", 4_000, "N"), lot("mid", 3_000), backed, lot("new", 2_000)],
      new Map([["old", 1_000]]),
      new Map(),
      { notelessDeductedCents: 7_000 },
    );
    // old: 6,000 - 1,000 drawn = 5,000, all deducted; mid: the other 2,000. The note, the overpayment and the newest lot are untouched.
    expect(free.map((l) => [l.memberCreditId, l.remainingCents])).toEqual([["noted", 4_000], ["mid", 1_000], ["p", 10_000], ["new", 2_000]]);
  });

  it("says which lots the noteless deductions landed on, including one they emptied (#5682)", () => {
    const { lots: free, notelessCentsByLotId } = freeCreditLots(
      [lot("old", 6_000), lot("noted", 4_000, "N"), lot("mid", 3_000), lot("new", 2_000)],
      new Map([["old", 1_000]]),
      new Map(),
      { notelessDeductedCents: 7_000 },
    );
    expect([...notelessCentsByLotId]).toEqual([["old", 5_000], ["mid", 2_000]]);
    expect(free.map((l) => l.memberCreditId)).toEqual(["noted", "mid", "new"]);
  });

  it("places a noteless deduction on the same lot when one booking's own slices are set aside for its retry", () => {
    const lots = [lot("n1", 5_000), lot("n2", 5_000)];
    // Normally: booking B drew all of n1, so the deduction lands on n2.
    expect(freeCreditLots(lots, new Map([["n1", 5_000]]), new Map(), { notelessDeductedCents: 3_000 }).lots.map((l) => [l.memberCreditId, l.remainingCents]))
      .toEqual([["n2", 2_000]]);
    // B's retry leaves its slice out of the drawn cents and sets it aside: n1 re-plans whole, and the deduction stays on n2.
    expect(freeCreditLots(lots, new Map(), new Map(), { notelessDeductedCents: 3_000, setAsideByLotId: new Map([["n1", 5_000]]) }).lots.map((l) => [l.memberCreditId, l.remainingCents]))
      .toEqual([["n1", 5_000], ["n2", 2_000]]);
  });

  it("does not change the write-down map it is given", () => {
    const writtenDown = new Map([["N", 6_000]]);
    freeCreditLots([lot("a", 5_000, "N")], new Map(), writtenDown);
    expect(writtenDown.get("N")).toBe(6_000);
  });
});

describe("the planner is its fill, refused on a shortfall (#4220)", () => {
  /** A small deterministic generator, so a failure names a reproducible seed. */
  function random(seed: number) {
    let state = seed >>> 0;
    return (max: number) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state % (max + 1);
    };
  }
  const types = ["CANCELLATION_REFUND", "ADMIN_ADJUSTMENT"] as const;

  it.each(Array.from({ length: 200 }, (_, seed) => seed))("matches fillLotsInOrder for generated lots and amounts (seed %i)", (seed) => {
    const next = random(seed);
    const lots: AppliedCreditLot[] = Array.from({ length: next(6) }, (_, index) => ({
      memberCreditId: `lot_${index}`,
      creditType: types[next(1)]!,
      openingCredit: next(3) === 0,
      xeroCreditNoteId: next(2) === 0 ? null : `note_${index}`,
      // #5204: some lots backed by an overpayment or prepayment.
      xeroCashCreditId: next(3) === 0 ? `cash_${index}` : null,
      // Zero and negative free credit too: the fill skips them, as the planner always did.
      remainingCents: next(10_000) - 500,
    }));
    const free = lots.reduce((sum, l) => sum + Math.max(0, l.remainingCents), 0);
    const applied = next(free + 2_000);
    const { slices, outstanding } = fillLotsInOrder(lots, applied);
    // The fill's own contract, independent of the planner that wraps it: positive slices, in
    // the lots' order, each within its lot, covering all it can and nothing more.
    expect(slices.every((slice) => slice.amountCents > 0 && slice.amountCents <= slice.lot.remainingCents)).toBe(true);
    expect(slices.map((slice) => lots.indexOf(slice.lot))).toEqual([...slices.map((slice) => lots.indexOf(slice.lot))].sort((x, y) => x - y));
    expect(slices.reduce((sum, slice) => sum + slice.amountCents, 0)).toBe(Math.min(applied, free));
    expect(outstanding).toBe(Math.max(0, applied - free));
    // Every lot before the last one used is used up.
    const last = slices.at(-1);
    for (const slice of slices.slice(0, -1)) expect(slice.amountCents).toBe(slice.lot.remainingCents);
    if (last && outstanding === 0) expect(last.amountCents).toBeLessThanOrEqual(last.lot.remainingCents);
    if (outstanding > 0) {
      expect(() => planAppliedCreditAllocation(lots, applied, CLUB_FORMAT_TEST)).toThrow(/member-credit ledger inconsistency/);
      return;
    }
    const plan = planAppliedCreditAllocation(lots, applied, CLUB_FORMAT_TEST);
    // #5204: a backed lot's share is allocated from its document, never a note and never minted.
    expect(plan.cashSlices).toEqual(
      slices.filter((s) => s.lot.xeroCashCreditId).map((s) => ({ memberCreditId: s.lot.memberCreditId, xeroCashCreditId: s.lot.xeroCashCreditId, amountCents: s.amountCents })),
    );
    expect(plan.noteAllocations).toEqual(
      slices.filter((s) => !s.lot.xeroCashCreditId && s.lot.xeroCreditNoteId).map((s) => ({ memberCreditId: s.lot.memberCreditId, xeroCreditNoteId: s.lot.xeroCreditNoteId, amountCents: s.amountCents })),
    );
    expect(plan.mintSlices).toEqual(
      slices.filter((s) => !s.lot.xeroCashCreditId && !s.lot.xeroCreditNoteId).map((s) => ({ memberCreditId: s.lot.memberCreditId, creditType: s.lot.creditType, openingCredit: s.lot.openingCredit, amountCents: s.amountCents })),
    );
    expect(plan.mintTotalCents).toBe(plan.mintSlices.reduce((sum, m) => sum + m.amountCents, 0));
    expect(plan.coveredCents).toBe(applied);
  });

  it("reports a shortfall as outstanding where the planner refuses, with the same message as before", () => {
    const lots: AppliedCreditLot[] = [{ memberCreditId: "a", creditType: "CANCELLATION_REFUND", openingCredit: false, xeroCreditNoteId: "NA", xeroCashCreditId: null, remainingCents: 4_000 }];
    expect(fillLotsInOrder(lots, 5_000)).toEqual({ slices: [{ lot: lots[0], amountCents: 4_000 }], outstanding: 1_000 });
    expect(() => planAppliedCreditAllocation(lots, 5_000, CLUB_FORMAT_TEST)).toThrow(
      "Applied credit $50.00 exceeds available credit-lot remaining by $10.00 — member-credit ledger inconsistency",
    );
  });
});

describe("overpayment-backed lots (#5204)", () => {
  const backed = (id: string, amountCents: number): CreditLotRow => ({ ...lot(id, amountCents), type: "ADMIN_ADJUSTMENT", xeroCashCreditId: `cash_${id}` });

  it("carries a lot's backing through its free credit, so the plan spends it from its own document", () => {
    const { lots: free } = freeCreditLots([backed("x", 6_000), lot("c", 3_000)], new Map([["x", 2_500]]), new Map());
    expect(free[0]).toMatchObject({ memberCreditId: "x", xeroCashCreditId: "cash_x", remainingCents: 3_500 });
    const plan = planAppliedCreditAllocation(free, 5_000, CLUB_FORMAT_TEST);
    expect(plan.cashSlices).toEqual([{ memberCreditId: "x", xeroCashCreditId: "cash_x", amountCents: 3_500 }]);
    expect(plan.mintSlices).toEqual([{ memberCreditId: "c", creditType: "CANCELLATION_REFUND", openingCredit: false, amountCents: 1_500 }]);
    expect(plan.mintTotalCents).toBe(1_500);
  });

  it("refuses a retry that would move cents a committed overpayment slice holds", () => {
    const plan = planAppliedCreditAllocation(freeCreditLots([backed("x", 6_000)], new Map(), new Map()).lots, 4_000, CLUB_FORMAT_TEST);
    expect(() =>
      assertPlanKeepsCommittedSlices("b1", [{ memberCreditId: "x", xeroCreditNoteId: "cash_x", amountCents: 4_000 }], plan, CLUB_FORMAT_TEST),
    ).not.toThrow();
    expect(() =>
      assertPlanKeepsCommittedSlices("b1", [{ memberCreditId: "x", xeroCreditNoteId: "cash_x", amountCents: 3_000 }], plan, CLUB_FORMAT_TEST),
    ).toThrow(AppliedCreditReplanDivergedError);
  });
});

describe("releaseNewestSlicesFirst (`INV-PAY-198`)", () => {
  const held = (id: string, amountCents: number, minute: number) => ({ id, amountCents, createdAt: new Date(Date.UTC(2026, 5, 1, 0, minute)) });
  const slices = [held("b", 3_000, 1), held("a", 5_000, 0), held("c", 1_000, 1)];

  it("MUTATION: takes from the newest first, the higher id first of one instant, and never below nothing", () => {
    expect(Object.fromEntries(releaseNewestSlicesFirst(slices, 2_500))).toEqual({ a: 5_000, b: 1_500, c: 0 });
    expect(Object.fromEntries(releaseNewestSlicesFirst(slices, 99_000))).toEqual({ a: 0, b: 0, c: 0 });
  });

  it("releases nothing for nothing, or less", () => {
    for (const cents of [0, -500]) expect(Object.fromEntries(releaseNewestSlicesFirst(slices, cents))).toEqual({ a: 5_000, b: 3_000, c: 1_000 });
  });
});

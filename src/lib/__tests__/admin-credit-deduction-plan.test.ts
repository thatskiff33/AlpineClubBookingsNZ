import { describe, expect, it } from "vitest";
import { planAdminCreditDeduction, type CashDeductionLot, type DeductionLot } from "@/lib/admin-credit-deduction-plan";

const lot = (overrides: Partial<DeductionLot> = {}): DeductionLot => ({
  memberCreditId: "lot-a", xeroCreditNoteId: "note-a", remainingCents: 1000,
  totalCents: 1000, hasSlices: false, writtenDownCents: 0, sharesNote: false, ...overrides,
});

const NO_CASH = { lots: [], returningCents: 0 };
const cashLot = (overrides: Partial<CashDeductionLot> = {}): CashDeductionLot => ({
  memberCreditId: "cash-lot-a", xeroCashCreditId: "overpayment-a", remainingCents: 800, ...overrides,
});

describe("admin credit deduction plan", () => {
  it("voids a whole untouched note", () => {
    expect(planAdminCreditDeduction(1000, 1000, NO_CASH, [lot()])).toEqual({
      notelessCents: 0, lines: [{ memberCreditId: "lot-a", xeroCreditNoteId: "note-a", amountCents: 1000, mode: "VOID", slices: [{ creditLotId: "lot-a", cents: 1000 }] }], cashLines: [],
    });
  });
  it("uses unbacked net credit before correcting a note", () => {
    const plan = planAdminCreditDeduction(700, 1500, NO_CASH, [lot()]);
    expect(plan.notelessCents).toBe(500);
    expect(plan.lines[0]).toMatchObject({ amountCents: 200, mode: "INVOICE" });
  });
  it("does not offer already deducted noteless credit again", () => {
    expect(planAdminCreditDeduction(1000, 1000, NO_CASH, [lot()]).notelessCents).toBe(0);
  });
  it("uses an invoice when a note has already been part spent", () => {
    expect(planAdminCreditDeduction(600, 600, NO_CASH, [lot({ remainingCents: 600, hasSlices: true })]).lines[0])
      .toMatchObject({ amountCents: 600, mode: "INVOICE" });
  });
  it("uses an invoice after an earlier write-down", () => {
    expect(planAdminCreditDeduction(600, 600, NO_CASH, [lot({ remainingCents: 600, writtenDownCents: 400 })]).lines[0]?.mode)
      .toBe("INVOICE");
  });
  it("plans one line for a note that funds two lots, so one reference and one set of keys cover it", () => {
    const shared = [lot({ sharesNote: true }), lot({ memberCreditId: "lot-b", sharesNote: true })];
    expect(planAdminCreditDeduction(1400, 2000, NO_CASH, shared).lines)
      .toEqual([{ memberCreditId: "lot-a", xeroCreditNoteId: "note-a", amountCents: 1400, mode: "INVOICE", slices: [{ creditLotId: "lot-a", cents: 1000 }, { creditLotId: "lot-b", cents: 400 }] }]);
    expect(planAdminCreditDeduction(2000, 2000, NO_CASH, shared).lines)
      .toMatchObject([{ memberCreditId: "lot-a", xeroCreditNoteId: "note-a", amountCents: 2000, mode: "INVOICE" }]);
  });
  it("never voids a note another lot shares, even when this lot is taken whole", () => {
    expect(planAdminCreditDeduction(1000, 1000, NO_CASH, [lot({ sharesNote: true })]).lines[0]?.mode).toBe("INVOICE");
  });
  it("keeps loader order between noted lots", () => {
    expect(planAdminCreditDeduction(1200, 2000, NO_CASH, [lot(), lot({ memberCreditId: "lot-b", xeroCreditNoteId: "note-b" })]).lines)
      .toMatchObject([{ memberCreditId: "lot-a", amountCents: 1000 }, { memberCreditId: "lot-b", amountCents: 200 }]);
  });
  it("never takes cash-backed credit as noteless money", () => {
    expect(() => planAdminCreditDeduction(600, 1000, { lots: [], returningCents: 500 }, [lot({ remainingCents: 500, totalCents: 500 })]))
      .toThrow(/overpayment|prepayment/);
  });
  // #5204, owner decision 3 (17 Nov 2026): backed credit may be deducted; the queue flags it.
  it("deducts overpayment-backed credit last, as lines per document, after the member's other credit", () => {
    const plan = planAdminCreditDeduction(1_100, 1_400, { lots: [cashLot(), cashLot({ memberCreditId: "cash-lot-b", remainingCents: 300 })], returningCents: 0 }, []);
    expect(plan).toEqual({ notelessCents: 300, lines: [], cashLines: [{ xeroCashCreditId: "overpayment-a", amountCents: 800 }] });
    expect(planAdminCreditDeduction(1_400, 1_400, { lots: [cashLot(), cashLot({ memberCreditId: "cash-lot-b", xeroCashCreditId: "prepayment-b", remainingCents: 300 })], returningCents: 0 }, []).cashLines)
      .toEqual([{ xeroCashCreditId: "overpayment-a", amountCents: 800 }, { xeroCashCreditId: "prepayment-b", amountCents: 300 }]);
  });
  it("leaves credit on its way back to its overpayment undeductible until the return finishes", () => {
    expect(() => planAdminCreditDeduction(1_000, 1_000, { lots: [cashLot()], returningCents: 200 }, []))
      .toThrow(/still being returned/);
    expect(planAdminCreditDeduction(800, 1_000, { lots: [cashLot()], returningCents: 200 }, []).cashLines)
      .toEqual([{ xeroCashCreditId: "overpayment-a", amountCents: 800 }]);
  });
  it("refuses one request that would both correct a credit note and take backed credit", () => {
    expect(() => planAdminCreditDeduction(1_500, 1_800, { lots: [cashLot()], returningCents: 0 }, [lot()]))
      .toThrow(/separate deduction/);
    expect(planAdminCreditDeduction(1_000, 1_800, { lots: [cashLot()], returningCents: 0 }, [lot()]).cashLines).toEqual([]);
  });
  it("leaves cents already promised to a booking unavailable", () => {
    expect(() => planAdminCreditDeduction(601, 600, NO_CASH, [lot()])).toThrow(/balance/);
  });
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("refuses invalid cents %s", (cents) => {
    expect(() => planAdminCreditDeduction(cents, 1000, NO_CASH, [lot()])).toThrow();
  });
});

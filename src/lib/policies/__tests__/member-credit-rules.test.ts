import { describe, expect, it } from "vitest";
import {
  ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT,
  assertMatchingIdempotentAdjustmentRequest,
  calculateAppliedCreditAmount,
  calculateRestoredCreditAmount,
  formatAdjustmentAmount,
  NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE,
  OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE,
  resolveAdjustmentSource,
  validateAdjustmentAmount,
  validateCreditApplicationAgainstBalance,
  validateNegativeAdjustmentAgainstBalance,
} from "@/lib/policies/member-credit";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

describe("member credit policy rules", () => {
  it("rejects zero admin adjustments", () => {
    expect(() => validateAdjustmentAmount(0)).toThrow(
      "Adjustment amount cannot be zero"
    );
    expect(() => validateAdjustmentAmount(1)).not.toThrow();
    expect(() => validateAdjustmentAmount(-1)).not.toThrow();
  });

  it("bounds negative admin adjustments by current balance", () => {
    expect(() => validateNegativeAdjustmentAgainstBalance(-1000, 1500, CLUB_FORMAT_TEST)).not.toThrow();
    expect(() => validateNegativeAdjustmentAgainstBalance(-1500, 1500, CLUB_FORMAT_TEST)).not.toThrow();
    expect(() => validateNegativeAdjustmentAgainstBalance(-1501, 1500, CLUB_FORMAT_TEST)).toThrow(
      "Cannot deduct $15.01: only $15.00 available"
    );
    expect(() => validateNegativeAdjustmentAgainstBalance(2500, 0, CLUB_FORMAT_TEST)).not.toThrow();
  });

  it("rejects insufficient booking-credit application", () => {
    expect(() => validateCreditApplicationAgainstBalance(0, 5000, CLUB_FORMAT_TEST)).toThrow(
      "Credit amount must be positive"
    );
    expect(() => validateCreditApplicationAgainstBalance(6000, 5000, CLUB_FORMAT_TEST)).toThrow(
      "Insufficient credit balance: $50.00 available, $60.00 requested"
    );
    expect(() => validateCreditApplicationAgainstBalance(5000, 5000, CLUB_FORMAT_TEST)).not.toThrow();
  });

  it("calculates applied and restored credit amounts in integer cents", () => {
    expect(calculateAppliedCreditAmount(3200)).toBe(-3200);
    expect(
      calculateRestoredCreditAmount([
        { amountCents: -3000 },
        { amountCents: -2000 },
      ])
    ).toBe(5000);
    expect(calculateRestoredCreditAmount([])).toBe(0);
  });

  // F20 F2 (#1887): the clamp appends a POSITIVE BOOKING_APPLIED offset row to
  // return the over-consumed slice, so BOOKING_APPLIED rows are no longer all
  // negative. The restored amount must be the SIGNED net (what is still
  // applied), not Σ|amount| — otherwise a default restore over-restores by
  // 2×excess. Clamped [-4000, +1000] nets to 3000 applied, so 3000 restores.
  it("restores the SIGNED net, not the abs-sum, when a clamp offset is present (#1887 F2)", () => {
    expect(
      calculateRestoredCreditAmount([
        { amountCents: -4000 },
        { amountCents: 1000 },
      ])
    ).toBe(3000);
    // A fully-clamped ledger (net 0) restores nothing rather than 2×|rows|.
    expect(
      calculateRestoredCreditAmount([
        { amountCents: -1000 },
        { amountCents: 1000 },
      ])
    ).toBe(0);
  });

  it("compares idempotent adjustment replays and detects conflicts", () => {
    const original = {
      memberId: "member-1",
      amountCents: 2500,
      description: "Service recovery",
      requestedById: "admin-1",
      grantAccount: "GOODWILL" as const,
      xeroCashCreditId: null,
      ownMoneyReceiptAccount: null,
      overlapGrantRequestId: null,
      overlapXeroCashCreditId: null,
    };

    expect(() =>
      assertMatchingIdempotentAdjustmentRequest(original, { ...original })
    ).not.toThrow();

    expect(() =>
      assertMatchingIdempotentAdjustmentRequest(original, {
        ...original,
        amountCents: 3000,
      })
    ).toThrow(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);

    expect(() =>
      assertMatchingIdempotentAdjustmentRequest(original, {
        ...original,
        grantAccount: "MEMBER_OWN_MONEY",
      })
    ).toThrow(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);

    // #5204: the same key cannot convert a different Xero overpayment.
    expect(() =>
      assertMatchingIdempotentAdjustmentRequest(original, {
        ...original,
        xeroCashCreditId: "overpayment-row",
      })
    ).toThrow(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);

    // #5527: nor can it name a different account for a member's own money.
    expect(() =>
      assertMatchingIdempotentAdjustmentRequest(original, {
        ...original,
        ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK",
      })
    ).toThrow(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);

    // #5682: nor can it mark a different grant, or a different Xero document, as sorted in Xero.
    for (const other of [{ overlapGrantRequestId: "other-grant" }, { overlapXeroCashCreditId: "other-overpayment" }]) {
      expect(() =>
        assertMatchingIdempotentAdjustmentRequest(original, { ...original, ...other })
      ).toThrow(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT);
    }
  });

  it("stores the grant and the Xero document a mark names, and refuses a mark that is not a positive amount (#5682)", () => {
    const names = { grantRequestId: "grant-1", xeroCashCreditId: "overpayment-row" };
    expect(resolveAdjustmentSource(2500, { sortedInXero: names })).toEqual({
      grantAccount: null,
      xeroCashCreditId: null,
      ownMoneyReceiptAccount: null,
      overlapGrantRequestId: "grant-1",
      overlapXeroCashCreditId: "overpayment-row",
    });
    expect(() => resolveAdjustmentSource(-2500, { sortedInXero: names })).toThrow(OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE);
  });

  it("stores the same two names for a deduction of a duplicate, and refuses one that is not a negative amount (ALP-1205)", () => {
    const names = { grantRequestId: "grant-1", xeroCashCreditId: "overpayment-row" };
    expect(resolveAdjustmentSource(-2500, { duplicateDeduction: names })).toEqual({
      grantAccount: null,
      xeroCashCreditId: null,
      ownMoneyReceiptAccount: null,
      overlapGrantRequestId: "grant-1",
      overlapXeroCashCreditId: "overpayment-row",
    });
    for (const cents of [0, 2500]) {
      expect(() => resolveAdjustmentSource(cents, { duplicateDeduction: names })).toThrow(NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE);
    }
  });

  it("formats signed adjustment amounts consistently", () => {
    // #3533: the adjustment reads as an amount, with its sign.
    expect(formatAdjustmentAmount(2500, CLUB_FORMAT_TEST)).toBe("+$25.00");
    expect(formatAdjustmentAmount(-2500, CLUB_FORMAT_TEST)).toBe("-$25.00");
  });
});

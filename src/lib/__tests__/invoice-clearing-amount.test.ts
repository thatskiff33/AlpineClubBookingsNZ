/**
 * `INV-PAY-017` (#3535): the one sizing of a note that clears an unpaid
 * booking's invoicing. The release, the cancel path, the repair tool and the
 * hold-clearing audit all call it, so these cases are the rule itself.
 * #5204 (owner option A, 17 Nov 2026): overpayment and prepayment cents still
 * held on the invoice are their own covered amount beside the credit notes.
 */
import { describe, expect, it, vi } from "vitest";
import {
  loadBookingClearingCoverage,
  loadInvoiceClearingCoverage,
  unpaidInvoiceClearingAmountCents,
} from "@/lib/invoice-clearing-amount";

const none = { xeroAllocatedAppliedCreditCents: 0, xeroAllocatedCashCreditCents: 0 };

describe("unpaidInvoiceClearingAmountCents (INV-PAY-017)", () => {
  it("clears the full price plus any change fee", () => {
    expect(unpaidInvoiceClearingAmountCents({ finalPriceCents: 15000, changeFeeCents: 1000, ...none })).toBe(16000);
  });

  it("subtracts only applied credit already allocated to the invoice in Xero", () => {
    expect(
      unpaidInvoiceClearingAmountCents({ finalPriceCents: 15000, changeFeeCents: 0, ...none, xeroAllocatedAppliedCreditCents: 5000 }),
    ).toBe(10000);
  });

  it("subtracts overpayment cents held on the invoice when no credit note covers it", () => {
    expect(
      unpaidInvoiceClearingAmountCents({ finalPriceCents: 15000, changeFeeCents: 500, ...none, xeroAllocatedCashCreditCents: 4000 }),
    ).toBe(11500);
  });

  it("subtracts credit-note and overpayment cover together, each once", () => {
    expect(
      unpaidInvoiceClearingAmountCents({
        finalPriceCents: 15000,
        changeFeeCents: 0,
        xeroAllocatedAppliedCreditCents: 3000,
        xeroAllocatedCashCreditCents: 4000,
      }),
    ).toBe(8000);
  });

  it("floors at zero, and never adds a negative allocation back", () => {
    expect(
      unpaidInvoiceClearingAmountCents({ finalPriceCents: 15000, changeFeeCents: 0, ...none, xeroAllocatedAppliedCreditCents: 20000 }),
    ).toBe(0);
    expect(
      unpaidInvoiceClearingAmountCents({
        finalPriceCents: 15000,
        changeFeeCents: 0,
        xeroAllocatedAppliedCreditCents: 10000,
        xeroAllocatedCashCreditCents: 10000,
      }),
    ).toBe(0);
    expect(
      unpaidInvoiceClearingAmountCents({
        finalPriceCents: 15000,
        changeFeeCents: 0,
        xeroAllocatedAppliedCreditCents: -500,
        xeroAllocatedCashCreditCents: -500,
      }),
    ).toBe(15000);
  });
});

describe("the clearing-coverage loaders (#5204, INV-SSOT)", () => {
  it("reads the note slices' amounts and the cash slices' held cents, never the cents on their way back", async () => {
    const cashAggregate = vi.fn(async () => ({ _sum: { heldCents: 2500 } }));
    const db = {
      memberCreditNoteAllocation: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 1000 } })) },
      memberCreditCashAllocation: { aggregate: cashAggregate },
    };
    await expect(loadBookingClearingCoverage(db as never, "booking_1")).resolves.toEqual({
      xeroAllocatedAppliedCreditCents: 1000,
      xeroAllocatedCashCreditCents: 2500,
    });
    expect(cashAggregate).toHaveBeenCalledWith({ where: { appliedToBookingId: "booking_1" }, _sum: { heldCents: true } });
  });

  it("maps every booking, zero where it holds no slice, in two grouped reads", async () => {
    const db = {
      memberCreditNoteAllocation: {
        groupBy: vi.fn(async () => [{ appliedToBookingId: "a", _sum: { amountCents: 700 } }]),
      },
      memberCreditCashAllocation: {
        groupBy: vi.fn(async () => [{ appliedToBookingId: "b", _sum: { heldCents: 900 } }]),
      },
    };
    const coverage = await loadInvoiceClearingCoverage(db as never, ["a", "b", "c"]);
    expect(coverage.get("a")).toEqual({ xeroAllocatedAppliedCreditCents: 700, xeroAllocatedCashCreditCents: 0 });
    expect(coverage.get("b")).toEqual({ xeroAllocatedAppliedCreditCents: 0, xeroAllocatedCashCreditCents: 900 });
    expect(coverage.get("c")).toEqual(none);
  });
});

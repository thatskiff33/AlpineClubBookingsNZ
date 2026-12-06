import { describe, expect, it } from "vitest";
import { alreadyCoveredPlan, type LiveInvoiceCoverage } from "@/lib/member-money/internal/invoice-live-cover";
import type { PrimaryInvoicePlan } from "@/lib/member-money/internal/primary-invoice-plan";

/** #5478: a COVERED invoice plan meets live invoice cover before it is written, never the unique index after. */

const TAX = "GST_INCLUSIVE_1500BP";
const STAY = "booking:child-a:charge";
const covered: PrimaryInvoicePlan = {
  outcome: "COVERED",
  legacyKey: "booking:child-a:invoice:v1",
  payloadHash: "a".repeat(64),
  lineTotalCents: 11500,
  lines: [{ description: "Stay", quantity: 1, unitAmount: 90 }, { description: "Late notice booking change fee", quantity: 1, unitAmount: 25 }],
  coverage: [
    { account: "BOOKING_REVENUE", chargeIdentity: STAY, coveredCents: 9000, taxCode: TAX },
    { account: "FEE_REVENUE", chargeIdentity: "fee:child-a:1", coveredCents: 2500, taxCode: TAX },
  ],
  frozenMapping: {
    source: "BUILT",
    componentTaxCodes: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY, taxCode: TAX }],
    taxAllocation: "PAUSED",
  },
};
const combinedCover: LiveInvoiceCoverage = { account: "FEE_REVENUE", chargeIdentity: "fee:child-a:1", documentRole: "COMBINED_GROUP_INVOICE", providerInvoiceId: "inv-group" };

describe("alreadyCoveredPlan (#5478)", () => {
  it("leaves a plan whose components no other document covers as it is", () => {
    expect(alreadyCoveredPlan(covered, [])).toBe(covered);
    expect(alreadyCoveredPlan(covered, [{ ...combinedCover, chargeIdentity: "fee:child-b:1" }])).toBe(covered);
    expect(alreadyCoveredPlan(covered, [{ ...combinedCover, account: "BOOKING_REVENUE" }])).toBe(covered);
  });

  it("turns a plan with a live-covered component into ALREADY_COVERED: no coverage, the same lines and hash, no component tax codes", () => {
    const result = alreadyCoveredPlan(covered, [combinedCover]);
    expect(result).toEqual({
      outcome: "CONFLICT",
      reason: "ALREADY_COVERED",
      problem: "fee:child-a:1 is already covered by the combined group invoice inv-group",
      legacyKey: covered.legacyKey,
      payloadHash: covered.payloadHash,
      lineTotalCents: covered.lineTotalCents,
      lines: covered.lines,
      frozenMapping: { source: "BUILT", componentTaxCodes: [], taxAllocation: "PAUSED" },
    });
    expect(result).not.toHaveProperty("coverage");
  });

  it("does not count cover the plan's own primary invoice holds, but does count another primary's and a combined invoice's for the same id", () => {
    const own: LiveInvoiceCoverage = { account: "BOOKING_REVENUE", chargeIdentity: STAY, documentRole: "PRIMARY_BOOKING_INVOICE", providerInvoiceId: "inv-a" };
    expect(alreadyCoveredPlan(covered, [own], "inv-a")).toBe(covered);
    expect(alreadyCoveredPlan(covered, [own], "inv-other")).toMatchObject({ reason: "ALREADY_COVERED", problem: `${STAY} is already covered by the primary invoice inv-a` });
    expect(alreadyCoveredPlan(covered, [own])).toMatchObject({ reason: "ALREADY_COVERED" });
    expect(alreadyCoveredPlan(covered, [{ ...combinedCover, providerInvoiceId: "inv-a" }], "inv-a")).toMatchObject({ reason: "ALREADY_COVERED" });
  });

  it("leaves a conflict of another reason as it is", () => {
    const conflict: PrimaryInvoicePlan = { ...covered, outcome: "CONFLICT", reason: "STAY_CENTS", problem: "short" };
    expect(alreadyCoveredPlan(conflict, [combinedCover])).toBe(conflict);
  });
});

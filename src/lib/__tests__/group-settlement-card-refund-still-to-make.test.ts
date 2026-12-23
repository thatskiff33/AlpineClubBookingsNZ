import { describe, expect, it } from "vitest";
import { settlementCardRefundStillToMake } from "@/lib/group-settlement-refund-plan";

describe("settlementCardRefundStillToMake (#5993)", () => {
  const card = "pi_card";
  it("never counts a bank settlement, whatever plan it stored", () => {
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: null, refundPlan: { c: 4500 } })).toBe(false);
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: null, refundPlan: {} })).toBe(false);
  });
  it("counts a card settlement with an unmade mirror plan or a per-child plan", () => {
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: card, refundPlan: { c: 4500 } })).toBe(true);
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: card, refundPlan: { perChildRefunds: { c: 900 } } })).toBe(true);
  });
  it("does not count a card settlement with no plan, an empty plan, or one already flipped", () => {
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: card, refundPlan: null })).toBe(false);
    expect(settlementCardRefundStillToMake({ status: "SUCCEEDED", stripePaymentIntentId: card, refundPlan: {} })).toBe(false);
    expect(settlementCardRefundStillToMake({ status: "REFUNDED", stripePaymentIntentId: card, refundPlan: { c: 4500 } })).toBe(false);
  });
});

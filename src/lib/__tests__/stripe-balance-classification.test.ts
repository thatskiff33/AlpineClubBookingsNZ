import { describe, expect, it } from "vitest";
import { memberMoneyEventKeys } from "@/lib/member-money";
import {
  classifyStripeBalanceTransaction,
  type StripeBalanceClassificationContext,
  type StripeBalanceFacts,
} from "@/lib/stripe-balance-classification";

const context: StripeBalanceClassificationContext = {
  journalledEventKeys: new Set([memberMoneyEventKeys.capture("intent-journalled"), memberMoneyEventKeys.refund("refund-journalled")]),
  reversedEventKeys: new Set([memberMoneyEventKeys.refund("refund-reversed")]),
  unrecognisedPaymentIds: new Set(["intent-link", "charge-link"]),
  disputeIds: new Set(["dispute-known"]),
};

const facts = (patch: Partial<StripeBalanceFacts>): StripeBalanceFacts =>
  ({ type: "charge", reportingCategory: "charge", sourceId: null, paymentIntentId: null, stripeRefundId: null, ...patch });
const classify = (patch: Partial<StripeBalanceFacts>) => classifyStripeBalanceTransaction(facts(patch), context);

describe("classifyStripeBalanceTransaction (#5069)", () => {
  it("matches a capture to its R06 and a refund to its R12 by Stripe id", () => {
    expect(classify({ paymentIntentId: "intent-journalled", sourceId: "charge-1" }))
      .toEqual({ class: "MEMBER_CAPTURE_JOURNALLED", journal: { eventKey: "capture:intent-journalled", reversal: false } });
    expect(classify({ type: "payment", paymentIntentId: "intent-new" })).toEqual({ class: "MEMBER_CAPTURE_NOT_JOURNALLED", journal: null });
    expect(classify({ type: "refund", reportingCategory: "refund", stripeRefundId: "refund-journalled", paymentIntentId: "intent-journalled" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-journalled", reversal: false } });
    expect(classify({ type: "refund", reportingCategory: "refund", stripeRefundId: "refund-new" }).class).toBe("MEMBER_REFUND_NOT_JOURNALLED");
  });

  it("matches a refund Stripe failed later to the reversal of its R12, not to the R12 itself", () => {
    expect(classify({ type: "refund_failure", reportingCategory: "refund_failure", stripeRefundId: "refund-reversed" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-reversed", reversal: true } });
    // Its R12 is journalled but nothing reversed it yet: the failure is not in the journal.
    expect(classify({ type: "refund_failure", reportingCategory: "refund_failure", stripeRefundId: "refund-journalled" }).class).toBe("MEMBER_REFUND_NOT_JOURNALLED");
  });

  it("names a payment the app did not create by its intent or its charge, when the journal does not hold it", () => {
    expect(classify({ paymentIntentId: "intent-link" }).class).toBe("UNRECOGNISED_PAYMENT");
    expect(classify({ sourceId: "charge-link", paymentIntentId: "intent-other" }).class).toBe("UNRECOGNISED_PAYMENT");
    expect(classify({ type: "refund", reportingCategory: "refund", paymentIntentId: "intent-link", stripeRefundId: "refund-unjournalled" }).class).toBe("UNRECOGNISED_PAYMENT");
  });

  it("lets a journal match win over an unrecognised-payment row: an intent matched and journalled later is the member's", () => {
    expect(classify({ paymentIntentId: "intent-journalled", sourceId: "charge-link" }))
      .toEqual({ class: "MEMBER_CAPTURE_JOURNALLED", journal: { eventKey: "capture:intent-journalled", reversal: false } });
    expect(classify({ type: "refund", reportingCategory: "refund", paymentIntentId: "intent-link", stripeRefundId: "refund-journalled" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-journalled", reversal: false } });
  });

  it("classes disputes, payouts, payout returns, adjustments and the rest by type and category", () => {
    expect(classify({ type: "adjustment", reportingCategory: "dispute", paymentIntentId: "intent-journalled" }).class).toBe("DISPUTE");
    expect(classify({ type: "adjustment", reportingCategory: "dispute_reversal" }).class).toBe("DISPUTE");
    expect(classify({ type: "adjustment", reportingCategory: "other_adjustment", sourceId: "dispute-known" }).class).toBe("DISPUTE");
    expect(classify({ type: "payout", reportingCategory: "payout" }).class).toBe("PAYOUT");
    expect(classify({ type: "payout_failure", reportingCategory: "payout_reversal" }).class).toBe("PAYOUT_FAILURE");
    expect(classify({ type: "payout_cancel", reportingCategory: "payout_reversal" }).class).toBe("PAYOUT_FAILURE");
    expect(classify({ type: "adjustment", reportingCategory: "other_adjustment" }).class).toBe("ADJUSTMENT");
    expect(classify({ type: "stripe_fee", reportingCategory: "fee" }).class).toBe("OTHER");
    // A charge naming no intent cannot be matched, so it is never called a member's.
    expect(classify({ paymentIntentId: null, sourceId: "charge-9" }).class).toBe("OTHER");
  });
});

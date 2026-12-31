import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, readStripeGroupReceiptKeys } from "@/lib/member-money";
import {
  classifyStripeBalanceTransaction,
  readStripeClassificationIds,
  type StripeBalanceClassificationContext,
  type StripeBalanceFacts,
} from "@/lib/stripe-balance-classification";

const context: StripeBalanceClassificationContext = {
  journalledEventKeys: new Set([memberMoneyEventKeys.capture("intent-journalled"), memberMoneyEventKeys.refund("refund-journalled"),
    memberMoneyEventKeys.stripeFee("txn-fee-posted"), memberMoneyEventKeys.stripePayout("txn-payout-posted"), memberMoneyEventKeys.stripePayoutReturn("txn-return-posted")]),
  reversedEventKeys: new Set([memberMoneyEventKeys.refund("refund-reversed")]),
  unrecognisedPaymentIds: new Set(["intent-link", "charge-link"]),
  disputeIds: new Set(["dispute-known"]),
  groupReceiptKeys: new Map(),
};

const facts = (patch: Partial<StripeBalanceFacts>): StripeBalanceFacts =>
  ({ id: "txn-1", type: "charge", reportingCategory: "charge", sourceId: null, paymentIntentId: null, stripeRefundId: null, ...patch });
const classify = (patch: Partial<StripeBalanceFacts>) => classifyStripeBalanceTransaction(facts(patch), context);

describe("classifyStripeBalanceTransaction (#5069)", () => {
  it("matches a capture to its R06 and a refund to its R12 by Stripe id", () => {
    expect(classify({ paymentIntentId: "intent-journalled", sourceId: "charge-1" }))
      .toEqual({ class: "MEMBER_CAPTURE_JOURNALLED", journal: { eventKey: "capture:intent-journalled", reversal: false }, fee: null });
    expect(classify({ type: "payment", paymentIntentId: "intent-new" })).toEqual({ class: "MEMBER_CAPTURE_NOT_JOURNALLED", journal: null, fee: null });
    expect(classify({ type: "refund", reportingCategory: "refund", stripeRefundId: "refund-journalled", paymentIntentId: "intent-journalled" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-journalled", reversal: false }, fee: null });
    expect(classify({ type: "refund", reportingCategory: "refund", stripeRefundId: "refund-new" }).class).toBe("MEMBER_REFUND_NOT_JOURNALLED");
  });

  it("matches a refund Stripe failed later to the reversal of its R12, not to the R12 itself", () => {
    expect(classify({ type: "refund_failure", reportingCategory: "refund_failure", stripeRefundId: "refund-reversed" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-reversed", reversal: true }, fee: null });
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
      .toEqual({ class: "MEMBER_CAPTURE_JOURNALLED", journal: { eventKey: "capture:intent-journalled", reversal: false }, fee: null });
    expect(classify({ type: "refund", reportingCategory: "refund", paymentIntentId: "intent-link", stripeRefundId: "refund-journalled" }))
      .toEqual({ class: "MEMBER_REFUND_JOURNALLED", journal: { eventKey: "refund:refund-journalled", reversal: false }, fee: null });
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

  it("matches a posted R16 to its transaction's fee and a posted R17, or its return, to the payout's own transaction (#4520)", () => {
    expect(classify({ id: "txn-fee-posted", paymentIntentId: "intent-journalled" })).toEqual({ class: "MEMBER_CAPTURE_JOURNALLED",
      journal: { eventKey: "capture:intent-journalled", reversal: false }, fee: { eventKey: "stripe-fee:txn-fee-posted", reversal: false } });
    // The fee is matched by the transaction's own id, never another transaction's of the same intent.
    expect(classify({ id: "txn-other", paymentIntentId: "intent-journalled" }).fee).toBeNull();
    expect(classify({ id: "txn-payout-posted", type: "payout", reportingCategory: "payout" }))
      .toEqual({ class: "PAYOUT", journal: { eventKey: "stripe-payout:txn-payout-posted", reversal: false }, fee: null });
    expect(classify({ id: "txn-payout-new", type: "payout", reportingCategory: "payout" })).toEqual({ class: "PAYOUT", journal: null, fee: null });
    expect(classify({ id: "txn-return-posted", type: "payout_failure", reportingCategory: "payout_reversal" }))
      .toEqual({ class: "PAYOUT_FAILURE", journal: { eventKey: "stripe-payout-return:txn-return-posted", reversal: false }, fee: null });
    // A payout's R17 key is not its return's: a return is never matched to the payout it returns.
    expect(classify({ id: "txn-payout-posted", type: "payout_failure", reportingCategory: "payout_reversal" }).journal).toBeNull();
  });
});


describe("group Stripe receipts (#4518 finding 8)", () => {
  it("maps each payment a posted receipt's own cash names, then requires that receipt to be journalled", async () => {
    const first = memberMoneyEventKeys.groupReceipt("settlement-1");
    const later = memberMoneyEventKeys.groupCardReceipt("settlement-1", "pi-later");
    const leg = (eventKey: string, intent: string, settlementId = "settlement-1") => ({ intent, eventKey, settlementId });
    // Evidence that names a payment its receipt's key does not matches nothing.
    const legs = vi.fn().mockResolvedValue([leg(first, "pi-group"), leg(later, "pi-later"),
      leg(memberMoneyEventKeys.groupCardReceipt("settlement-1", "pi-key"), "pi-other")]);
    const ids = await readStripeClassificationIds({
      $queryRaw: legs,
      unrecognisedStripePayment: { findMany: vi.fn().mockResolvedValue([]) },
      stripeDispute: { findMany: vi.fn().mockResolvedValue([]) },
    } as never, ["pi-group", "pi-group", "pi-later", "pi-unposted"]);
    expect(legs).toHaveBeenCalledOnce();
    const [strings, ...values] = legs.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const statement = Prisma.sql(strings, ...values);
    const text = statement.sql.replace(/\s+/g, " ");
    expect(text).toContain(`WHERE l.account = 'STRIPE_CLEARING' AND l.side = 'DEBIT' AND starts_with(m."eventKey", ?::text) AND l.evidence ->> ?::text = ANY(?::text[]) ORDER BY l.id`);
    // Every id is in the one bound array, never in the text.
    expect(statement.values).toEqual(["stripePaymentIntentId", "group-receipt:", "stripePaymentIntentId", ["pi-group", "pi-later", "pi-unposted"]]);
    expect(ids.groupReceiptKeys).toEqual(new Map([["pi-group", first], ["pi-later", later]]));
    const groupContext = { ...context, ...ids, journalledEventKeys: new Set([first, later]), unrecognisedPaymentIds: new Set(["pi-group"]) };
    for (const [paymentIntentId, eventKey] of [["pi-group", first], ["pi-later", later]] as const) {
      expect(classifyStripeBalanceTransaction(facts({ paymentIntentId }), groupContext)).toEqual({ class: "MEMBER_CAPTURE_JOURNALLED", journal: { eventKey, reversal: false }, fee: null });
    }
    expect(classifyStripeBalanceTransaction(facts({ paymentIntentId: "pi-unposted" }), groupContext).journal).toBeNull();
    expect(classifyStripeBalanceTransaction(facts({ paymentIntentId: "pi-group" }), { ...groupContext,
      journalledEventKeys: new Set(), unrecognisedPaymentIds: new Set() }).class).toBe("MEMBER_CAPTURE_NOT_JOURNALLED");
    expect(classifyStripeBalanceTransaction(facts({ type: "refund", paymentIntentId: "pi-group", stripeRefundId: "re-group" }),
      { ...groupContext, unrecognisedPaymentIds: new Set() }).class).toBe("MEMBER_REFUND_NOT_JOURNALLED");
  });

  it("asks nothing for no ids, and a long list in one read", async () => {
    const $queryRaw = vi.fn().mockResolvedValue([]);
    await readStripeGroupReceiptKeys({ $queryRaw } as never, []);
    expect($queryRaw).not.toHaveBeenCalled();
    await readStripeGroupReceiptKeys({ $queryRaw } as never, Array.from({ length: 70_000 }, (_, n) => `pi-${n}`));
    expect($queryRaw).toHaveBeenCalledOnce();
  });
});

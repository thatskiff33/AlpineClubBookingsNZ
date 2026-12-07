import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { balanceTransactionEvidence, payoutHead } from "@/lib/stripe-balance-evidence";

// Hand-written Stripe-shaped objects: only the fields the mapping reads (#5069).
const txn = (patch: Partial<Record<keyof Stripe.BalanceTransaction, unknown>> = {}) => ({
  id: "txn-1", object: "balance_transaction", type: "charge", reporting_category: "charge",
  amount: 5000, fee: 190, net: 4810, currency: "nzd", created: 1_782_864_000,
  fee_details: [
    { type: "stripe_fee", amount: 165, currency: "nzd", description: "Stripe processing fees", application: null },
    { type: "tax", amount: 25, currency: "nzd", description: "GST", application: null },
  ],
  source: { id: "charge-1", object: "charge", payment_intent: "intent-1" },
  ...patch,
}) as unknown as Stripe.BalanceTransaction;

const payout = (patch: Partial<Record<keyof Stripe.Payout, unknown>> = {}) => ({
  id: "payout-1", object: "payout", amount: 2810, currency: "nzd", status: "paid", automatic: true,
  arrival_date: 1_783_036_800, created: 1_782_864_000, failure_balance_transaction: null, ...patch,
}) as unknown as Stripe.Payout;

describe("balanceTransactionEvidence", () => {
  it("stores a charge's cents, fee components and intent as Stripe sent them", () => {
    expect(balanceTransactionEvidence(txn())).toEqual({
      ok: true,
      value: {
        id: "txn-1", type: "charge", reportingCategory: "charge", amountCents: 5000, feeCents: 190, netCents: 4810, currency: "nzd",
        feeDetails: [
          { type: "stripe_fee", amount: 165, currency: "nzd", description: "Stripe processing fees", application: null },
          { type: "tax", amount: 25, currency: "nzd", description: "GST", application: null },
        ],
        sourceId: "charge-1", paymentIntentId: "intent-1", stripeRefundId: null, payoutId: null,
        stripeCreatedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
  });

  it("names a refund's refund and intent, a dispute's intent, and a payout only on the payout's own transaction", () => {
    const ids = (source: unknown) => {
      const mapped = balanceTransactionEvidence(txn({ type: "refund", amount: -2000, fee: 0, net: -2000, fee_details: [], source }));
      return mapped.ok && [mapped.value.sourceId, mapped.value.paymentIntentId, mapped.value.stripeRefundId, mapped.value.payoutId];
    };
    expect(ids({ id: "refund-1", object: "refund", payment_intent: "intent-1" })).toEqual(["refund-1", "intent-1", "refund-1", null]);
    expect(ids({ id: "dispute-1", object: "dispute", payment_intent: { id: "intent-1" } })).toEqual(["dispute-1", "intent-1", null, null]);
    expect(ids({ id: "payout-1", object: "payout" })).toEqual(["payout-1", null, null, "payout-1"]);
    // An unexpanded source is an id and nothing more: no intent or payout is inferred from its prefix.
    expect(ids("payout-1")).toEqual(["payout-1", null, null, null]);
    expect(ids(null)).toEqual([null, null, null, null]);
    expect(ids({ id: "fee-1", object: "application_fee", payment_intent: "intent-1" })).toEqual(["fee-1", null, null, null]);
  });

  it("keeps the currency as sent, case included", () => {
    const mapped = balanceTransactionEvidence(txn({ currency: "NZD" }));
    expect(mapped.ok && mapped.value.currency).toBe("NZD");
  });

  it.each([
    [{ net: 4811 }, "amount 5000 less fee 190 is not net 4811"],
    [{ fee: 189, net: 4811 }, "its fee_details sum to 190, not its fee 189"],
    [{ amount: 50.5, net: 4810.5 }, "its amount, fee or net is not integer cents"],
    [{ currency: "nz" }, "its currency is not a three-letter code"],
    [{ created: 0 }, "it has no creation time"],
    [{ reporting_category: "" }, "it has no type or reporting category"],
    [{ fee_details: [{ type: "stripe_fee", amount: "190", currency: "nzd" }] }, "a fee_details component is malformed"],
    [{ id: "" }, "it has no Stripe id"],
    // The cents columns are 32-bit integers: one past their bound is refused here, not failed at the insert.
    [{ amount: 2_147_483_648, fee: 0, net: 2_147_483_648, fee_details: [] }, "its amount, fee or net is not integer cents"],
    [{ fee_details: [{ type: "stripe_fee", amount: 190, currency: "aud", description: null, application: null }] }, "a fee_details component is in aud, not the transaction's nzd"],
  ])("refuses a transaction that does not add up or is malformed: %o", (patch, problem) => {
    expect(balanceTransactionEvidence(txn(patch))).toEqual({ ok: false, id: (patch as { id?: string }).id ?? "txn-1", problem });
  });
});

describe("payoutHead", () => {
  it("stores the payout's status, amount, arrival date and failure transaction", () => {
    expect(payoutHead(payout({ status: "failed", failure_balance_transaction: { id: "txn-7" } }))).toEqual({
      ok: true,
      value: {
        id: "payout-1", amountCents: 2810, currency: "nzd", status: "FAILED", automatic: true,
        arrivalDate: new Date("2026-07-03T00:00:00.000Z"), failureBalanceTransactionId: "txn-7",
        stripeCreatedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
    for (const [stripe, stored] of [["pending", "PENDING"], ["in_transit", "IN_TRANSIT"], ["paid", "PAID"], ["canceled", "CANCELED"]] as const) {
      const mapped = payoutHead(payout({ status: stripe }));
      expect(mapped.ok && mapped.value.status).toBe(stored);
    }
  });

  it("refuses a status the app does not know rather than reading it as one it does", () => {
    expect(payoutHead(payout({ status: "returned" }))).toEqual({ ok: false, id: "payout-1", problem: "its status returned is not one the app knows" });
    expect(payoutHead(payout({ status: "constructor" }))).toMatchObject({ ok: false });
    expect(payoutHead(payout({ amount: 1.5 }))).toMatchObject({ ok: false, problem: "its amount is not integer cents" });
    expect(payoutHead(payout({ automatic: undefined }))).toMatchObject({ ok: false });
  });
});

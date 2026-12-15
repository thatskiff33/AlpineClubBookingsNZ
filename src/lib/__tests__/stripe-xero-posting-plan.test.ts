import { describe, expect, it } from "vitest";
import {
  planStripeFeeDocument,
  planStripeFeeTax,
  planStripePayoutSend,
  stripeFeeCentsOf,
  stripeFeeEligibility,
  stripePayoutEligibility,
  stripeXeroCorrelationKeys,
  stripeXeroIdempotencyKey,
  stripeXeroReference,
} from "@/lib/stripe-xero-posting-plan";
import { stripeFeeTaxComponentCents } from "@/lib/stripe-fee-tax-treatment";

// #4997: the Stripe fee and payout poster's pure rules.

describe("the fee a balance transaction carries", () => {
  it("is Stripe's fee on a charge, negative when a refund gives part back, and the amount taken for a stand-alone fee", () => {
    expect(stripeFeeCentsOf({ reportingCategory: "charge", amountCents: 20_000, feeCents: 656 })).toBe(656);
    expect(stripeFeeCentsOf({ reportingCategory: "refund", amountCents: -4_000, feeCents: -120 })).toBe(-120);
    // A Radar or billing fee Stripe charged on its own carries no `fee`; its amount left the balance.
    expect(stripeFeeCentsOf({ reportingCategory: "fee", amountCents: -500, feeCents: 0 })).toBe(500);
    expect(stripeFeeCentsOf({ reportingCategory: "payout", amountCents: -19_000, feeCents: 0 })).toBe(0);
  });

  it("reads only Stripe's tax components, and refuses components it cannot read or that do not add up to the fee", () => {
    const details = [
      { type: "stripe_fee", amount: 570, currency: "nzd" },
      { type: "tax", amount: 86, currency: "nzd" },
    ];
    expect(stripeFeeTaxComponentCents(details, 656)).toBe(86);
    expect(stripeFeeTaxComponentCents([{ type: "stripe_fee", amount: 40 }], 40)).toBe(0);
    // A stand-alone Stripe fee stores no components and no fee of its own.
    expect(stripeFeeTaxComponentCents([], 0)).toBe(0);
    expect(stripeFeeTaxComponentCents(details, 600)).toBeNull();
    expect(stripeFeeTaxComponentCents([{ type: "tax", amount: "86" }], 86)).toBeNull();
    expect(stripeFeeTaxComponentCents(null, 0)).toBeNull();
  });
});

describe("which fees post", () => {
  const base = { feeCents: 320, currency: "nzd", baseCurrency: "NZD", stripeDate: "2026-11-03", postFrom: "2026-11-01" } as const;

  it("posts a member's fee, a fee on a payment the app did not create, and a stand-alone Stripe fee", () => {
    expect(stripeFeeEligibility({ ...base, cls: "MEMBER_CAPTURE_JOURNALLED" })).toEqual({ eligible: true });
    expect(stripeFeeEligibility({ ...base, cls: "MEMBER_CAPTURE_NOT_JOURNALLED" })).toEqual({ eligible: true });
    expect(stripeFeeEligibility({ ...base, cls: "UNRECOGNISED_PAYMENT" })).toEqual({ eligible: true });
    expect(stripeFeeEligibility({ ...base, cls: "OTHER" })).toEqual({ eligible: true });
  });

  it("posts the start date itself, and nothing before it, so a history back-fill posts nothing", () => {
    expect(stripeFeeEligibility({ ...base, cls: "OTHER", stripeDate: "2026-11-01" })).toEqual({ eligible: true });
    expect(stripeFeeEligibility({ ...base, cls: "OTHER", stripeDate: "2026-10-31" })).toMatchObject({ eligible: false, reason: expect.stringContaining("before the start date") });
  });

  it("never posts a dispute, another currency or a transaction with no fee", () => {
    expect(stripeFeeEligibility({ ...base, cls: "DISPUTE" })).toMatchObject({ eligible: false, reason: "it is a dispute" });
    expect(stripeFeeEligibility({ ...base, cls: "OTHER", currency: "aud" })).toMatchObject({ eligible: false });
    expect(stripeFeeEligibility({ ...base, cls: "OTHER", feeCents: 0 })).toMatchObject({ eligible: false, reason: "it carries no fee" });
  });
});

describe("which payouts post", () => {
  const paid = { status: "PAID", automatic: true, currency: "nzd", baseCurrency: "NZD", arrivalDate: "2026-11-05", postFrom: "2026-11-01" };

  it("posts a paid automatic payout in the club's currency arriving on or after the start", () => {
    expect(stripePayoutEligibility(paid)).toEqual({ eligible: true });
    expect(stripePayoutEligibility({ ...paid, arrivalDate: "2026-11-01" })).toEqual({ eligible: true });
  });

  it("leaves a manual payout, one not yet paid, another currency, and one before the start", () => {
    expect(stripePayoutEligibility({ ...paid, automatic: false })).toMatchObject({ eligible: false, reason: expect.stringContaining("manual") });
    expect(stripePayoutEligibility({ ...paid, status: "IN_TRANSIT" })).toMatchObject({ eligible: false });
    expect(stripePayoutEligibility({ ...paid, currency: "usd" })).toMatchObject({ eligible: false });
    expect(stripePayoutEligibility({ ...paid, arrivalDate: "2026-10-31" })).toMatchObject({ eligible: false });
    expect(stripePayoutEligibility({ ...paid, arrivalDate: null })).toMatchObject({ eligible: false });
  });
});

describe("keys and references", () => {
  it("keys each fact by its Stripe id alone, and its Xero request by that key and the document date", () => {
    expect(stripeXeroCorrelationKeys.fee("txn_1")).toBe("stripe-fee:txn_1:v1");
    expect(stripeXeroCorrelationKeys.payout("po_1")).toBe("stripe-payout:po_1:v1");
    expect(stripeXeroCorrelationKeys.payoutReturn("po_1", "txn_9")).toBe("stripe-payout-return:po_1:txn_9:v1");
    const key = stripeXeroCorrelationKeys.fee("txn_1");
    // A re-dated fee is a new Xero request; a retry on the same date is the same one.
    expect(stripeXeroIdempotencyKey(key, "2026-11-01")).not.toBe(stripeXeroIdempotencyKey(key, "2026-10-30"));
    expect(stripeXeroIdempotencyKey(key, "2026-10-30")).toBe("stripe-fee:txn_1:v1:2026-10-30");
  });

  it("references a re-dated fee exactly as an undated one: Stripe's id and the Stripe date", () => {
    const undated = planStripeFeeDocument({ feeCents: 210, stripeDate: "2026-10-30", lockDay: null });
    const redated = planStripeFeeDocument({ feeCents: 210, stripeDate: "2026-10-30", lockDay: "2026-10-31" });
    expect(undated.documentDate).not.toBe(redated.documentDate);
    expect(stripeXeroReference("txn_1", "2026-10-30")).toBe("txn_1 2026-10-30");
  });
});

describe("a fee's document date: re-dated past a lock, never held", () => {
  it("keeps the Stripe date with no lock, or a lock before it", () => {
    expect(planStripeFeeDocument({ feeCents: 320, stripeDate: "2026-11-03", lockDay: null })).toEqual({
      kind: "SPEND", amountCents: 320, documentDate: "2026-11-03", redated: false, description: "Stripe fee",
    });
    expect(planStripeFeeDocument({ feeCents: 320, stripeDate: "2026-11-03", lockDay: "2026-10-31" })).toMatchObject({ documentDate: "2026-11-03", redated: false });
  });

  it("moves a fee on or before the lock to the first open day, and says so on the line", () => {
    expect(planStripeFeeDocument({ feeCents: 210, stripeDate: "2026-10-30", lockDay: "2026-10-31" })).toEqual({
      kind: "SPEND", amountCents: 210, documentDate: "2026-11-01", redated: true,
      description: "Stripe fee, re-dated after Xero lock, Stripe date 2026-10-30",
    });
    expect(planStripeFeeDocument({ feeCents: 210, stripeDate: "2026-10-31", lockDay: "2026-10-31" })).toMatchObject({ documentDate: "2026-11-01", redated: true });
  });

  it("sends a fee Stripe gave back as Receive Money, for its positive amount", () => {
    expect(planStripeFeeDocument({ feeCents: -120, stripeDate: "2026-11-03", lockDay: null })).toMatchObject({ kind: "RECEIVE", amountCents: 120, description: "Stripe fee refund" });
  });

  it("refuses a zero fee rather than sending an empty document", () => {
    expect(() => planStripeFeeDocument({ feeCents: 0, stripeDate: "2026-11-03", lockDay: null })).toThrow();
  });
});

describe("a payout or return: sent on its own date or held, never re-dated", () => {
  it("sends on the Stripe date when the period is open, and holds on or before the lock", () => {
    expect(planStripePayoutSend({ stripeDate: "2026-11-05", lockDay: null })).toEqual({ send: true, documentDate: "2026-11-05" });
    expect(planStripePayoutSend({ stripeDate: "2026-11-05", lockDay: "2026-10-31" })).toEqual({ send: true, documentDate: "2026-11-05" });
    expect(planStripePayoutSend({ stripeDate: "2026-10-31", lockDay: "2026-10-31" })).toEqual({ send: false, hold: "HOLD_PERIOD_LOCKED" });
    expect(planStripePayoutSend({ stripeDate: "2026-10-30", lockDay: "2026-10-31" })).toEqual({ send: false, hold: "HOLD_PERIOD_LOCKED" });
  });

  it("holds every payout while a lock is set later than today", () => {
    // Today is frozen at 2026-07-01; Xero allows a lock in the future.
    expect(planStripePayoutSend({ stripeDate: "2026-07-01", lockDay: "2026-08-31" })).toEqual({ send: false, hold: "HOLD_PERIOD_LOCKED" });
  });
});

describe("a fee's GST", () => {
  const fee = { feeCents: 656, registered: true, taxComponentCents: 86, journalInputGstCents: null } as const;

  it("claims exactly Stripe's tax component under Sales tax on expenses when the club chose input GST", () => {
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST" })).toEqual({ ok: true, category: "SALES_TAX_ON_EXPENSES", taxAmountCents: 86, claimsInputGst: true });
  });

  it("records the whole fee with no tax under Exempt by default, with no tax component, or for an unregistered club", () => {
    expect(planStripeFeeTax({ ...fee, treatment: "STRIPE_FEES" })).toEqual({ ok: true, category: "EXEMPT", taxAmountCents: 0, claimsInputGst: false });
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", taxComponentCents: 0 })).toMatchObject({ category: "EXEMPT", taxAmountCents: 0 });
    // The caller narrows the treatment by registration (`stripeFeeTaxTreatmentOn`): unregistered is STRIPE_FEES.
    expect(planStripeFeeTax({ ...fee, registered: false, treatment: "STRIPE_FEES" })).toMatchObject({ category: "EXEMPT", taxAmountCents: 0 });
  });

  it("takes the journal's R16 input GST over Stripe's breakdown, so Xero and the journal agree", () => {
    expect(planStripeFeeTax({ ...fee, treatment: "STRIPE_FEES", journalInputGstCents: 86 })).toMatchObject({ category: "SALES_TAX_ON_EXPENSES", taxAmountCents: 86 });
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", journalInputGstCents: 0 })).toMatchObject({ category: "EXEMPT", taxAmountCents: 0 });
    // A refunded fee's R16 credits input GST back: the journal's sign is Stripe's, and the line carries its size.
    expect(planStripeFeeTax({ feeCents: -115, registered: true, treatment: "INPUT_GST", taxComponentCents: -15, journalInputGstCents: -15 })).toMatchObject({ taxAmountCents: 15 });
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", journalInputGstCents: -86 })).toMatchObject({ ok: false });
  });

  it("claims a refunded fee's tax back by its size, and never works GST out from a rate", () => {
    expect(planStripeFeeTax({ feeCents: -115, registered: true, treatment: "INPUT_GST", taxComponentCents: -15, journalInputGstCents: null })).toMatchObject({ taxAmountCents: 15 });
    // A fee with no stored tax claims none, whatever 15% of it would be.
    expect(planStripeFeeTax({ feeCents: 1_000, registered: true, treatment: "INPUT_GST", taxComponentCents: 0, journalInputGstCents: null })).toMatchObject({ taxAmountCents: 0 });
  });

  it("refuses tax it cannot place: unreadable components, the wrong sign, more than the fee, or a claim on an unregistered date", () => {
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", taxComponentCents: null })).toMatchObject({ ok: false });
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", taxComponentCents: -86 })).toMatchObject({ ok: false });
    expect(planStripeFeeTax({ ...fee, treatment: "INPUT_GST", taxComponentCents: 700 })).toMatchObject({ ok: false });
    expect(planStripeFeeTax({ ...fee, registered: false, treatment: "STRIPE_FEES", journalInputGstCents: 86 })).toMatchObject({ ok: false });
  });
});

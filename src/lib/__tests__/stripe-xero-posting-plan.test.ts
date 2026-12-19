import { describe, expect, it } from "vitest";
import {
  judgeStripeXeroAdoption,
  MAX_STRIPE_FEE_REDATES,
  planStripeFeeDocument,
  planStripeFeeTax,
  planStripePayoutSend,
  planStripeXeroCancel,
  redateStripeFeeAfterLockRefusal,
  resumeStripeFeeDocument,
  stripeFeeCentsOf,
  stripeFeeDocumentMatches,
  stripeFeeEligibility,
  stripeFeeTaxCategoriesNeeded,
  stripePayoutEligibility,
  stripeTransferMatches,
  stripeXeroCancelReason,
  stripeXeroCorrelationKeys,
  stripeXeroIdempotencyKey,
  stripeXeroReference,
} from "@/lib/stripe-xero-posting-plan";
import type { ClubTaxSchedule } from "@/lib/club-tax-settings";
import { requireCalendarDate } from "@/lib/club-time";
import { readStripeFeeComponents, stripeFeeTaxComponentCents } from "@/lib/stripe-fee-tax-treatment";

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

  it("reads the components once for the journal and the poster: zero ones dropped, the two refusals told apart", () => {
    expect(readStripeFeeComponents([{ type: "stripe_fee", amount: 570, description: "Stripe processing fees" }, { type: "tax", amount: 0 }], 570)).toEqual({
      ok: true, components: [{ type: "stripe_fee", amountCents: 570, description: "Stripe processing fees" }],
    });
    expect(readStripeFeeComponents([{ type: "tax", amount: 1.5 }], 1.5)).toEqual({ ok: false, problem: "not-components" });
    expect(readStripeFeeComponents({ type: "tax", amount: 86 }, 86)).toEqual({ ok: false, problem: "not-components" });
    expect(readStripeFeeComponents([{ type: "tax", amount: 86 }], 87)).toEqual({ ok: false, problem: "not-sum" });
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
  it("keys each fact by its Stripe id alone, and its Xero request by that key, the document date and the body", () => {
    expect(stripeXeroCorrelationKeys.fee("txn_1")).toBe("stripe-fee:txn_1:v1");
    expect(stripeXeroCorrelationKeys.payout("po_1")).toBe("stripe-payout:po_1:v1");
    expect(stripeXeroCorrelationKeys.payoutReturn("po_1", "txn_9")).toBe("stripe-payout-return:po_1:txn_9:v1");
    const key = stripeXeroCorrelationKeys.fee("txn_1");
    const body = { bankAccountCode: "606", accountCode: "404", contactId: "c-1", taxType: "INPUT2", amountCents: 656, taxAmountCents: 86 };
    // A re-dated fee is a new Xero request; a retry on the same date with the same body is the same one.
    expect(stripeXeroIdempotencyKey(key, "2026-11-01", body)).not.toBe(stripeXeroIdempotencyKey(key, "2026-10-30", body));
    expect(stripeXeroIdempotencyKey(key, "2026-10-30", body)).toBe(stripeXeroIdempotencyKey(key, "2026-10-30", { ...body }));
    expect(stripeXeroIdempotencyKey(key, "2026-10-30", body)).toMatch(/^stripe-fee:txn_1:v1:2026-10-30:[0-9a-f]{12}$/);
    // The field order is not material; the fields are.
    expect(stripeXeroIdempotencyKey(key, "2026-10-30", body)).toBe(stripeXeroIdempotencyKey(key, "2026-10-30", Object.fromEntries(Object.entries(body).reverse())));
  });

  it("changes the key when a remap after a refusal changes the body, so Xero never sees one key with two bodies", () => {
    const key = stripeXeroCorrelationKeys.payout("po_1");
    const body = { fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 19_000 };
    const sent = stripeXeroIdempotencyKey(key, "2026-10-30", body);
    expect(stripeXeroIdempotencyKey(key, "2026-10-30", { ...body, toBankAccountCode: "091" })).not.toBe(sent);
    expect(stripeXeroIdempotencyKey(key, "2026-10-30", { ...body, amountCents: 19_001 })).not.toBe(sent);
    expect(stripeXeroIdempotencyKey(stripeXeroCorrelationKeys.fee("txn_1"), "2026-10-30", { contactId: "c-1", taxType: null })).not.toBe(
      stripeXeroIdempotencyKey(stripeXeroCorrelationKeys.fee("txn_1"), "2026-10-30", { contactId: "c-2", taxType: null }),
    );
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

describe("what Xero already holds under a reference", () => {
  const reference = "txn_1 2026-10-30";
  const matchesAmount = (doc: { status: string; amountCents: number }) => doc.amountCents === 500;

  it("adopts the one live document that is this fact, and finds nothing in an empty answer", () => {
    expect(judgeStripeXeroAdoption([], matchesAmount, reference)).toEqual({ outcome: "none" });
    const live = { status: "AUTHORISED", amountCents: 500 };
    expect(judgeStripeXeroAdoption([{ status: "DELETED", amountCents: 500 }, live], matchesAmount, reference)).toEqual({ outcome: "adopt", doc: live });
  });

  it("refuses to send again over a deleted or voided document", () => {
    for (const status of ["DELETED", "VOIDED"]) {
      expect(judgeStripeXeroAdoption([{ status, amountCents: 500 }], matchesAmount, reference)).toMatchObject({
        outcome: "conflict", code: "XERO_REFERENCE_CONFLICT", message: expect.stringContaining("deleted or voided"),
      });
    }
  });

  it("adopts none of two live documents", () => {
    const two = [{ status: "AUTHORISED", amountCents: 500 }, { status: "AUTHORISED", amountCents: 500 }];
    expect(judgeStripeXeroAdoption(two, matchesAmount, reference)).toMatchObject({ outcome: "conflict", code: "XERO_REFERENCE_CONFLICT", message: expect.stringContaining("2 documents") });
  });

  it("adopts none whose accounts, amount or tax differ", () => {
    expect(judgeStripeXeroAdoption([{ status: "AUTHORISED", amountCents: 501 }], matchesAmount, reference)).toMatchObject({
      outcome: "conflict", code: "XERO_REFERENCE_CONFLICT", message: expect.stringContaining("differ"),
    });
  });

  it("matches a fee's document on its type, bank, total and tax, and a transfer on its amount and both banks", () => {
    const expected = { kind: "SPEND" as const, bankAccountCode: "606", amountCents: 656, taxAmountCents: 86 };
    const doc = { type: "SPEND", bankAccountCode: "606", totalCents: 656, totalTaxCents: 86 };
    expect(stripeFeeDocumentMatches(doc, expected)).toBe(true);
    expect(stripeFeeDocumentMatches({ ...doc, type: "RECEIVE" }, expected)).toBe(false);
    expect(stripeFeeDocumentMatches({ ...doc, bankAccountCode: "607" }, expected)).toBe(false);
    expect(stripeFeeDocumentMatches({ ...doc, totalCents: 655 }, expected)).toBe(false);
    // The same fee recorded with no GST claimed is not this run's document: adopting it would record the planned GST as fact.
    expect(stripeFeeDocumentMatches({ ...doc, totalTaxCents: 0 }, expected)).toBe(false);
    expect(stripeFeeDocumentMatches({ ...doc, totalTaxCents: null }, expected)).toBe(false);
    const transfer = { amountCents: 19_000, fromBankAccountCode: "606", toBankAccountCode: "090" };
    expect(stripeTransferMatches(transfer, transfer)).toBe(true);
    expect(stripeTransferMatches({ ...transfer, fromBankAccountCode: "090", toBankAccountCode: "606" }, transfer)).toBe(false);
    expect(stripeTransferMatches({ ...transfer, amountCents: 18_999 }, transfer)).toBe(false);
  });
});

describe("cancelling a posting, and an earlier send whose answer was lost", () => {
  const base = { stripeDate: "2026-10-30", payoutStatus: null };

  it("cancels a posting switched off, or dated before a start date moved past it, but never a return for its own date", () => {
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_FEE_POSTING", postFrom: null })?.code).toBe("POSTING_SWITCHED_OFF");
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", postFrom: null })?.code).toBe("POSTING_SWITCHED_OFF");
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_TRANSFER", postFrom: "2026-11-01" })?.code).toBe("BEFORE_POSTING_START_DATE");
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_TRANSFER", postFrom: "2026-11-01" })?.message).toBe("This Stripe item is dated 2026-10-30, before the posting start date 2026-11-01, so nothing was sent to Xero. Enter it in Xero by hand if it is not already there.");
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_FEE_POSTING", postFrom: "2026-10-30" })).toBeNull();
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", postFrom: "2026-11-01" })).toBeNull();
  });

  it("cancels a payout Stripe failed or cancelled before its transfer was sent; a return reads no payout status", () => {
    for (const payoutStatus of ["FAILED", "CANCELED"]) {
      expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_TRANSFER", postFrom: "2026-10-01", payoutStatus })?.code).toBe("PAYOUT_FAILED_BEFORE_SEND");
      expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_RETURN_TRANSFER", postFrom: "2026-10-01", payoutStatus })).toBeNull();
    }
    expect(stripeXeroCancelReason({ ...base, queueType: "STRIPE_PAYOUT_TRANSFER", postFrom: "2026-10-01", payoutStatus: "PAID" })).toBeNull();
  });

  it("cancels without calling Xero when nothing was sent, and looks the reference up first after an earlier send", () => {
    const cancel = { code: "PAYOUT_FAILED_BEFORE_SEND" as const, message: "failed" };
    expect(planStripeXeroCancel(null, "2026-10-30")).toEqual({ action: "proceed" });
    expect(planStripeXeroCancel(cancel, undefined)).toEqual({ action: "cancel", cancel });
    expect(planStripeXeroCancel(cancel, "2026-10-30")).toEqual({ action: "look-up-first", cancel });
  });
});

describe("a fee's date across runs and lock refusals", () => {
  const planned = planStripeFeeDocument({ feeCents: 210, stripeDate: "2026-10-30", lockDay: null });

  it("sends today's plan when no earlier run sent anything, or it sent the same date", () => {
    expect(resumeStripeFeeDocument({ planned, stripeDate: "2026-10-30", lockDay: "2026-10-01", sentDocumentDate: undefined, sentLockDay: undefined })).toEqual({ plan: planned, lockDay: "2026-10-01" });
    expect(resumeStripeFeeDocument({ planned, stripeDate: "2026-10-30", lockDay: null, sentDocumentDate: "2026-10-30", sentLockDay: undefined }).plan).toBe(planned);
  });

  it("re-sends a stored re-dated date with the lock day it was chosen against, though the lock has moved since", () => {
    const resumed = resumeStripeFeeDocument({ planned, stripeDate: "2026-10-30", lockDay: null, sentDocumentDate: "2026-11-01", sentLockDay: "2026-10-31" });
    expect(resumed.lockDay).toBe("2026-10-31");
    expect(resumed.plan).toMatchObject({ documentDate: "2026-11-01", redated: true, kind: "SPEND", amountCents: 210, description: "Stripe fee, re-dated after Xero lock, Stripe date 2026-10-30" });
  });

  it("re-sends a stored Stripe date undated, though a lock now covers it", () => {
    const lockedNow = planStripeFeeDocument({ feeCents: -210, stripeDate: "2026-10-30", lockDay: "2026-10-31" });
    const resumed = resumeStripeFeeDocument({ planned: lockedNow, stripeDate: "2026-10-30", lockDay: "2026-10-31", sentDocumentDate: "2026-10-30", sentLockDay: undefined });
    expect(resumed.plan).toMatchObject({ documentDate: "2026-10-30", redated: false, kind: "RECEIVE", description: "Stripe fee refund" });
    expect(resumed.lockDay).toBe("2026-10-31");
  });

  it("re-dates to the first open day after the re-read lock when that lock explains the refusal", () => {
    expect(redateStripeFeeAfterLockRefusal({ redates: 0, refusedDate: "2026-10-30", refreshedLockDay: "2026-10-31", feeCents: 210, stripeDate: "2026-10-30" })).toMatchObject({
      stop: false, lockDay: "2026-10-31", plan: { documentDate: "2026-11-01", redated: true },
    });
  });

  it("stops after the last re-date, or when the re-read lock does not cover the refused date", () => {
    const stopAtBound = redateStripeFeeAfterLockRefusal({ redates: MAX_STRIPE_FEE_REDATES, refusedDate: "2026-11-01", refreshedLockDay: "2026-11-05", feeCents: 210, stripeDate: "2026-10-30" });
    expect(stopAtBound).toMatchObject({ stop: true, code: "XERO_PERIOD_LOCK_UNEXPLAINED", message: expect.stringContaining(`after ${MAX_STRIPE_FEE_REDATES} re-date(s)`) });
    expect(redateStripeFeeAfterLockRefusal({ redates: MAX_STRIPE_FEE_REDATES - 1, refusedDate: "2026-11-01", refreshedLockDay: "2026-11-05", feeCents: 210, stripeDate: "2026-10-30" }).stop).toBe(false);
    expect(redateStripeFeeAfterLockRefusal({ redates: 0, refusedDate: "2026-11-01", refreshedLockDay: "2026-10-31", feeCents: 210, stripeDate: "2026-10-30" })).toMatchObject({ stop: true, code: "XERO_PERIOD_LOCK_UNEXPLAINED" });
    expect(redateStripeFeeAfterLockRefusal({ redates: 0, refusedDate: "2026-11-01", refreshedLockDay: null, feeCents: 210, stripeDate: "2026-10-30" })).toMatchObject({ stop: true, message: expect.stringContaining("none read") });
  });
});

describe("the tax categories a fee must have mapped before it is queued", () => {
  const period = (effectiveFrom: string, gstRegistered: boolean) => ({ gstRegistered, effectiveFrom: requireCalendarDate(effectiveFrom) }) as ClubTaxSchedule[number];
  const start = requireCalendarDate("2026-10-01");

  it("needs Exempt when a registered period runs from the start on, and Sales tax on expenses too under input GST", () => {
    const schedule = [period("2010-10-01", true)];
    expect(stripeFeeTaxCategoriesNeeded(schedule, start, "STRIPE_FEES")).toEqual(["EXEMPT"]);
    expect(stripeFeeTaxCategoriesNeeded(schedule, start, "INPUT_GST")).toEqual(["EXEMPT", "SALES_TAX_ON_EXPENSES"]);
  });

  it("needs nothing when no period from the start on is registered", () => {
    expect(stripeFeeTaxCategoriesNeeded([period("2010-10-01", false)], start, "INPUT_GST")).toEqual([]);
    // A registered period that ended on or before the start does not count.
    expect(stripeFeeTaxCategoriesNeeded([period("2010-10-01", true), period("2026-10-01", false)], start, "STRIPE_FEES")).toEqual([]);
  });

  it("counts a registered period that starts after the start, or one in force on it", () => {
    expect(stripeFeeTaxCategoriesNeeded([period("2010-10-01", false), period("2027-04-01", true)], start, "STRIPE_FEES")).toEqual(["EXEMPT"]);
    expect(stripeFeeTaxCategoriesNeeded([period("2010-10-01", true), period("2026-10-02", false)], start, "STRIPE_FEES")).toEqual(["EXEMPT"]);
  });
});

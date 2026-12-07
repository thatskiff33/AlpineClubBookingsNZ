import { describe, expect, it } from "vitest";
import { journalKeysOfStripeClearingLegs, type StripeClearingLeg } from "@/lib/member-money";
import { buildStripeClearingReport, type ClearingTransaction, type StripeClearingReportInput } from "@/lib/stripe-clearing-report";

// The report's arithmetic over hand-built evidence and journal legs (#5069); the snapshot read is proven on
// PostgreSQL in `stripe-clearing-report.realdb.test.ts`.
const FROM = new Date("2026-07-01T00:00:00.000Z");
const TO = new Date("2026-07-02T00:00:00.000Z");
const at = (hour: number) => new Date(FROM.getTime() + hour * 3_600_000);

const leg = (eventKey: string, side: "DEBIT" | "CREDIT", amountCents: number, effectiveAt: Date, reversesEventKey: string | null = null): StripeClearingLeg => ({
  eventKey, reversesEventKey, side, amountCents, effectiveAt, currency: "NZD",
  kind: reversesEventKey ? "OTHER" : eventKey.startsWith("capture:") ? "CAPTURE" : eventKey.startsWith("refund:") ? "REFUND" : "OTHER",
});
const txn = (id: string, type: string, amountCents: number, feeCents: number, patch: Partial<ClearingTransaction> = {}): ClearingTransaction => ({
  id, type, reportingCategory: type === "payout_failure" ? "payout_reversal" : type, amountCents, feeCents, netCents: amountCents - feeCents, currency: "nzd",
  sourceId: null, paymentIntentId: null, stripeRefundId: null, payoutId: null, stripeCreatedAt: at(12), ...patch,
});

function scenario(captureLegCents = 5000): StripeClearingReportInput {
  const legs = [
    leg("capture:intent-old", "DEBIT", 3000, new Date("2026-06-20T00:00:00.000Z")),
    leg("refund:refund-2", "CREDIT", 400, new Date("2026-06-25T00:00:00.000Z")),
    leg("capture:intent-1", "DEBIT", captureLegCents, at(10)),
    leg("refund:refund-1", "CREDIT", 2000, at(11)),
    leg("kept-capture:intent-9", "DEBIT", 700, at(13)),
    leg("reversal:journal-r2", "DEBIT", 400, at(14), "refund:refund-2"),
    // After the range: in neither the closing balance nor the range's legs.
    leg("capture:intent-later", "DEBIT", 9000, new Date("2026-07-03T00:00:00.000Z")),
  ];
  const transactions = [
    txn("txn-1", "charge", 5000, 190, { paymentIntentId: "intent-1", sourceId: "charge-1" }),
    txn("txn-2", "refund", -2000, 0, { stripeRefundId: "refund-1", paymentIntentId: "intent-1", sourceId: "refund-1" }),
    txn("txn-3", "refund_failure", 400, 0, { stripeRefundId: "refund-2", sourceId: "refund-2" }),
    txn("txn-4", "charge", 1000, 57, { paymentIntentId: "intent-link", sourceId: "charge-link" }),
    txn("txn-5", "charge", 800, 52, { paymentIntentId: "intent-new", sourceId: "charge-new" }),
    txn("txn-6", "stripe_fee", -500, 0),
    txn("txn-7", "payout", -2810, 0, { payoutId: "payout-1", sourceId: "payout-1" }),
    txn("txn-8", "payout", -1000, 0, { payoutId: "payout-2", sourceId: "payout-2" }),
    txn("txn-9", "adjustment", -1000, 2500, { reportingCategory: "dispute", sourceId: "dispute-1", paymentIntentId: "intent-1" }),
  ];
  return {
    from: FROM, to: TO, transactions, legs,
    coverage: { earliest: at(-48), newest: at(20) },
    sweep: { lastGoodRunAt: at(25), refusedIds: [] },
    context: {
      ...journalKeysOfStripeClearingLegs(legs),
      unrecognisedPaymentIds: new Set(["intent-link"]),
      disputeIds: new Set(),
    },
    payouts: [
      { id: "payout-1", amountCents: 2810, currency: "nzd", status: "PAID", automatic: true, arrivalDate: new Date("2026-07-03T00:00:00.000Z"), stripeCreatedAt: at(12),
        composition: { listable: true, transactions: [
          txn("txn-0a", "charge", 5000, 190, { paymentIntentId: "intent-1" }),
          txn("txn-0b", "refund", -2000, 0, { stripeRefundId: "refund-1" }),
          txn("txn-7", "payout", -2810, 0, { payoutId: "payout-1" }),
        ] } },
      { id: "payout-2", amountCents: 1000, currency: "nzd", status: "PENDING", automatic: false, arrivalDate: null, stripeCreatedAt: at(12),
        composition: { listable: false, reason: "A manual payout: Stripe does not say which balance transactions it carried." } },
    ],
  };
}

describe("buildStripeClearingReport (#5069)", () => {
  it("rolls journal clearing from opening to closing over the range's captures, refunds and other legs", () => {
    const [nzd] = buildStripeClearingReport(scenario()).currencies;
    expect(nzd!.currency).toBe("NZD");
    expect(nzd!.journal).toEqual({ openingCents: 2600, capturesCents: 5000, refundsCents: -2000, otherCents: 1100, closingCents: 6700 });
    expect(nzd!.journal.openingCents + nzd!.journal.capturesCents + nzd!.journal.refundsCents + nzd!.journal.otherCents).toBe(nzd!.journal.closingCents);
  });

  it("proves journal legs matched by Stripe id, plus every listed item, equal Stripe's own movement", () => {
    const report = buildStripeClearingReport(scenario());
    const [nzd] = report.currencies;
    expect(nzd!.stripe).toEqual({ transactions: 9, grossCents: -110, feesCents: -2799, movementCents: -2909 });
    expect(nzd!.proof).toEqual({ journalMatchedCents: 3400, listedCents: -6309, stripeMovementCents: -2909, differenceCents: 0, disagreements: [], journalOnlyCents: 700 });
    expect(report.balanced).toBe(true);
    // The kept capture's leg is in the journal but named by no transaction: balanced arithmetic, incomplete report.
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.warnings).toEqual([expect.stringContaining("holds 7.00 NZD of clearing")]);
    expect(nzd!.categories).toMatchObject({
      FEE_ON_JOURNALLED_ITEM: { count: 1, listedCents: -190 },
      UNRECOGNISED_PAYMENT: { count: 1, amountCents: 1000, feeCents: 57, listedCents: 943 },
      MEMBER_ITEM_NOT_JOURNALLED: { count: 1, listedCents: 748 },
      DISPUTE: { count: 1, amountCents: -1000, feeCents: 2500, listedCents: -3500 },
      OTHER: { count: 1, listedCents: -500 },
      PAYOUT: { count: 1, listedCents: -2810 },
      PAYOUT_UNATTRIBUTABLE: { count: 1, listedCents: -1000 },
      ADJUSTMENT: { count: 0 },
    });
    expect(nzd!.listed.find((item) => item.category === "PAYOUT_UNATTRIBUTABLE")).toMatchObject({ transactionId: "txn-8", reason: expect.stringContaining("manual payout") });
    // A leg in the range that no transaction in the range names.
    expect(nzd!.journalOnlyLegs).toEqual([{ eventKey: "kept-capture:intent-9", effectiveAt: at(13).toISOString(), signedCents: 700 }]);
  });

  it("names the match that disagrees when the journal's capture is not Stripe's", () => {
    const report = buildStripeClearingReport(scenario(4999));
    expect(report.currencies[0]!.proof).toMatchObject({ differenceCents: 1, disagreements: [{ eventKey: "capture:intent-1", reversal: false, transactionIds: ["txn-1"], stripeCents: 5000, journalCents: 4999 }] });
    expect(report.balanced).toBe(false);
    expect(report.verdict).toBe("DIFFERENCE");
  });

  it("is BALANCED only when the proof balances and nothing makes it incomplete", () => {
    const input = scenario();
    const clean = { ...input, legs: input.legs.filter((entry) => entry.eventKey !== "kept-capture:intent-9") };
    const clearContext = { ...clean, context: { ...clean.context, ...journalKeysOfStripeClearingLegs(clean.legs) } };
    const report = buildStripeClearingReport(clearContext);
    expect(report.currencies[0]!.proof.journalOnlyCents).toBe(0);
    expect(report).toMatchObject({ verdict: "BALANCED", balanced: true, warnings: [] });
  });

  it("is INCOMPLETE, not balanced, when evidence for the end of the range is missing (the sweep stopped mid-range)", () => {
    // The reviewer's case: the sweep was refused from hour 6; the journal's capture and refund after it are journal-only.
    const input = scenario();
    const report = buildStripeClearingReport({
      ...input,
      transactions: input.transactions.filter((t) => t.id !== "txn-1" && t.id !== "txn-2"),
      coverage: { earliest: at(-48), newest: at(5) },
      sweep: { lastGoodRunAt: at(6), refusedIds: [] },
    });
    const [nzd] = report.currencies;
    expect(nzd!.proof.differenceCents).toBe(0);
    expect(nzd!.proof.journalOnlyCents).toBe(5000 - 2000 + 700);
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.warnings).toEqual(expect.arrayContaining([expect.stringContaining("reaches only"), expect.stringContaining("NZD of clearing")]));
  });

  it("takes the last good sweep as the evidence's reach when the newest transaction is older (a quiet club)", () => {
    const quiet = buildStripeClearingReport({ ...scenario(), coverage: { earliest: at(-48), newest: at(-1) }, sweep: { lastGoodRunAt: at(30), refusedIds: [] } });
    expect(quiet.warnings.some((w) => w.includes("reaches only"))).toBe(false);
    const stale = buildStripeClearingReport({ ...scenario(), coverage: { earliest: at(-48), newest: at(-1) }, sweep: { lastGoodRunAt: null, refusedIds: [] } });
    expect(stale.warnings).toEqual(expect.arrayContaining([expect.stringContaining("last good sweep none recorded")]));
  });

  it("is INCOMPLETE when a sweep that read the range refused a transaction", () => {
    const report = buildStripeClearingReport({ ...scenario(), sweep: { lastGoodRunAt: at(25), refusedIds: ["txn-bad"] } });
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.warnings).toEqual(expect.arrayContaining([expect.stringContaining("txn-bad")]));
  });

  it("shows each payout's composition, or why it cannot be attributed", () => {
    const { payouts } = buildStripeClearingReport(scenario());
    expect(payouts[0]).toMatchObject({ id: "payout-1", attributable: true, capturesCents: 5000, refundsCents: -2000, feesCents: -190, otherCents: 0, payoutCents: -2810, leftInClearingCents: 0, arrivalDate: "2026-07-03" });
    expect(payouts[1]).toMatchObject({ id: "payout-2", attributable: false, reason: expect.stringContaining("manual payout") });
  });

  it("warns, and is INCOMPLETE, when the range runs outside the stored evidence", () => {
    const late = buildStripeClearingReport({ ...scenario(), coverage: { earliest: at(5), newest: at(20) } });
    expect(late.warnings).toEqual(expect.arrayContaining([expect.stringContaining("after the range starts")]));
    expect(late.verdict).toBe("INCOMPLETE");
    expect(buildStripeClearingReport({ ...scenario(), coverage: { earliest: null, newest: null } }).warnings).toEqual(expect.arrayContaining([expect.stringContaining("No Stripe balance evidence")]));
  });
});

import { describe, expect, it, vi } from "vitest";
import { journalKeysOfStripeClearingLegs, memberMoneyEventKeys, readStripeClearingLegs, type StripeClearingLeg } from "@/lib/member-money";
import { buildStripeClearingReport, type ClearingTransaction, type StripeClearingReportInput } from "@/lib/stripe-clearing-report";
import type { ClearingXeroPosting } from "@/lib/stripe-clearing-report-xero";

// The report's arithmetic over hand-built evidence and journal legs (#5069); the snapshot read is proven on
// PostgreSQL in `stripe-clearing-report.realdb.test.ts`.
const FROM = new Date("2026-07-01T00:00:00.000Z");
const TO = new Date("2026-07-02T00:00:00.000Z");
const at = (hour: number) => new Date(FROM.getTime() + hour * 3_600_000);

const leg = (eventKey: string, side: "DEBIT" | "CREDIT", amountCents: number, effectiveAt: Date, reversesEventKey: string | null = null): StripeClearingLeg => ({
  eventKey, reversesEventKey, side, amountCents, effectiveAt, currency: "NZD",
  kind: reversesEventKey ? "OTHER" : eventKey.startsWith("capture:") ? "CAPTURE" : eventKey.startsWith("refund:") ? "REFUND"
    : eventKey.startsWith("stripe-fee:") ? "FEE" : eventKey.startsWith("stripe-payout") ? "PAYOUT" : "OTHER",
});
const txn = (id: string, type: string, amountCents: number, feeCents: number, patch: Partial<ClearingTransaction> = {}): ClearingTransaction => ({
  id, type, reportingCategory: type === "payout_failure" ? "payout_reversal" : type, amountCents, feeCents, netCents: amountCents - feeCents, currency: "nzd",
  sourceId: null, paymentIntentId: null, stripeRefundId: null, payoutId: null, stripeCreatedAt: at(12), ...patch,
});

const CODING: StripeClearingReportInput["coding"] = {
  STRIPE_CLEARING: { mappingKey: "stripeBankAccount", code: "606" },
  STRIPE_FEES: { mappingKey: "stripeFees", code: null },
  INPUT_GST: { mappingKey: "stripeFeeInputGst", code: null },
  BANK: { mappingKey: "memberReceiptsBankAccount", code: null, note: "Not a setting yet" },
};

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
    from: FROM, to: TO, transactions, legs, coding: CODING, feeTaxTreatment: "STRIPE_FEES", holdsInputGstLegs: false, xeroPostings: [],
    coverage: { earliest: at(-48), newest: at(20) },
    sweep: { lastGoodRunAt: at(25), refusedIds: [] },
    context: {
      ...journalKeysOfStripeClearingLegs(legs),
      unrecognisedPaymentIds: new Set(["intent-link"]),
      groupReceiptKeys: new Map(), disputeIds: new Set(),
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
    expect(nzd!.journal).toEqual({ openingCents: 2600, capturesCents: 5000, refundsCents: -2000, feesCents: 0, payoutsCents: 0, otherCents: 1100, closingCents: 6700 });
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

  it("matches a posted R16 and R17 by Stripe id: a capture less its fee, paid out, balances with nothing listed (#4520)", () => {
    // Capture 20000, Stripe keeps 320 (278 fee, 42 tax), the 19680 rest paid out; the journal holds R06, R16 and R17.
    const legs = [
      leg("capture:intent-a", "DEBIT", 20_000, at(1)),
      leg("stripe-fee:txn-a", "CREDIT", 320, at(1)),
      leg("stripe-payout:txn-p", "CREDIT", 19_680, at(5)),
    ];
    const input: StripeClearingReportInput = {
      from: FROM, to: TO, legs, coding: CODING, feeTaxTreatment: "STRIPE_FEES", holdsInputGstLegs: false, xeroPostings: [],
      transactions: [
        txn("txn-a", "charge", 20_000, 320, { paymentIntentId: "intent-a", stripeCreatedAt: at(1) }),
        txn("txn-p", "payout", -19_680, 0, { payoutId: "po-a", stripeCreatedAt: at(5) }),
      ],
      coverage: { earliest: at(-48), newest: at(20) },
      sweep: { lastGoodRunAt: at(25), refusedIds: [] },
      context: { ...journalKeysOfStripeClearingLegs(legs), unrecognisedPaymentIds: new Set(), groupReceiptKeys: new Map(), disputeIds: new Set() },
      payouts: [],
    };
    const report = buildStripeClearingReport(input);
    const [nzd] = report.currencies;
    expect(nzd!.journal).toEqual({ openingCents: 0, capturesCents: 20_000, refundsCents: 0, feesCents: -320, payoutsCents: -19_680, otherCents: 0, closingCents: 0 });
    expect(nzd!.listed).toEqual([]);
    expect(nzd!.proof).toEqual({ journalMatchedCents: 0, listedCents: 0, stripeMovementCents: 0, differenceCents: 0, disagreements: [], journalOnlyCents: 0 });
    expect(report.verdict).toBe("BALANCED");
    expect(report.coding.BANK.note).toMatch(/Not a setting yet/);
    expect(report.coding.INPUT_GST).toEqual({ mappingKey: "stripeFeeInputGst", code: null });

    // Without the R16 the fee is listed for posting; without the R17 the payout is listed: still balanced, never matched.
    const unposted = legs.slice(0, 1);
    const before = buildStripeClearingReport({ ...input, legs: unposted, context: { ...input.context, ...journalKeysOfStripeClearingLegs(unposted) } });
    expect(before.currencies[0]!.listed.map((item) => [item.transactionId, item.category, item.listedCents]))
      .toEqual([["txn-a", "FEE_ON_JOURNALLED_ITEM", -320], ["txn-p", "PAYOUT_UNATTRIBUTABLE", -19_680]]);
    expect(before.balanced).toBe(true);

    // An R16 for the wrong amount disagrees by name.
    const wrong = [legs[0]!, leg("stripe-fee:txn-a", "CREDIT", 300, at(1)), legs[2]!];
    const disagreeing = buildStripeClearingReport({ ...input, legs: wrong, context: { ...input.context, ...journalKeysOfStripeClearingLegs(wrong) } });
    expect(disagreeing.verdict).toBe("DIFFERENCE");
    expect(disagreeing.currencies[0]!.proof.disagreements).toEqual([
      { eventKey: "stripe-fee:txn-a", reversal: false, transactionIds: ["txn-a"], stripeCents: -320, journalCents: -300 },
    ]);
  });

  it("mentions a fee already posted to input GST only when the snapshot holds one", () => {
    const unused = buildStripeClearingReport(scenario());
    expect(unused.coding.INPUT_GST.note).toBeUndefined();
    const posted = buildStripeClearingReport({ ...scenario(), holdsInputGstLegs: true });
    expect(posted.coding.INPUT_GST.note).toMatch(/from now on/);
    expect(posted.coding.INPUT_GST.note).toMatch(/already posted/);
    expect(unused.coding.BANK.note).toMatch(/Not a setting yet/);
    const unset = buildStripeClearingReport({ ...scenario(), feeTaxTreatment: "INPUT_GST" });
    expect(unset.coding.INPUT_GST.note).toMatch(/No Xero account is set/);
    expect(unset.coding.BANK.note).toMatch(/Not a setting yet/);
    const set = buildStripeClearingReport({
      ...scenario(),
      feeTaxTreatment: "INPUT_GST",
      coding: { ...CODING, INPUT_GST: { mappingKey: "stripeFeeInputGst", code: "820" } },
    });
    expect(set.coding.INPUT_GST).toEqual({ mappingKey: "stripeFeeInputGst", code: "820" });
    expect(set.coding.BANK.note).toMatch(/Not a setting yet/);
  });
});

describe("the report's Xero side (#4997 PR 2b)", () => {
  const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
  const posting = (kind: ClearingXeroPosting["kind"], stripeId: string, amountCents: number, operation: Partial<ClearingXeroPosting["operation"]>, facts: unknown = null): ClearingXeroPosting => ({
    kind, stripeId, amountCents, stripeDate: day(kind === "PAYOUT" ? "2026-07-03" : "2026-07-01"), facts,
    operation: { status: "SUCCEEDED", lastErrorCode: null, manuallyResolvedAt: null, responsePayload: null, ...operation },
  });
  const held = { status: "FAILED", lastErrorCode: "XERO_PERIOD_LOCKED", responsePayload: { name: "StripeXeroPostingStop", code: "XERO_PERIOD_LOCKED", facts: { stripeDate: "2026-07-03", lockDay: "2026-07-04" } } };
  const redated = { stripeDate: "2026-07-01", documentDate: "2026-07-05", redated: true, lockDay: "2026-07-04" };

  function withPostings(xeroPostings: ClearingXeroPosting[]) {
    const input = scenario();
    return buildStripeClearingReport({
      ...input, xeroPostings,
      transactions: [...input.transactions, txn("txn-10", "payout_failure", 2810, 0, { payoutId: "payout-1", sourceId: "payout-1" }), txn("txn-11", "stripe_fee", -75, 0, { reportingCategory: "fee" })],
    }).xero;
  }

  it("gives every fee, payout and return in the range one Xero state, and none to a transaction with no fee", () => {
    const xero = withPostings([
      posting("FEE", "txn-1", 190, {}, { stripeDate: "2026-07-01", documentDate: "2026-07-01", redated: false, lockDay: null }),
      posting("FEE", "txn-4", 57, {}, redated),
      posting("FEE", "txn-5", 52, { status: "PENDING" }),
      posting("FEE", "txn-11", 75, { status: "FAILED", lastErrorCode: "XERO_PERIOD_LOCK_UNEXPLAINED" }),
      posting("PAYOUT", "payout-1", 2810, held),
      posting("PAYOUT", "payout-2", 1000, { status: "CANCELLED", lastErrorCode: "PAYOUT_FAILED_BEFORE_SEND" }),
      posting("PAYOUT_RETURN", "txn-10", 2810, { ...held, manuallyResolvedAt: at(20) }),
      // Outside the range: named by no transaction or payout the report read.
      posting("FEE", "txn-elsewhere", 10, {}, redated),
    ]);
    expect(xero.items.map((item) => [item.kind, item.stripeId, item.state])).toEqual([
      ["PAYOUT", "payout-1", "HELD_PERIOD_LOCKED"],
      ["PAYOUT", "payout-2", "CANCELLED"],
      ["FEE", "txn-1", "POSTED"],
      ["FEE", "txn-4", "POSTED_REDATED"],
      ["FEE", "txn-5", "QUEUED"],
      // A dispute's fee is never queued (#4911).
      ["FEE", "txn-9", "NOT_QUEUED"],
      ["PAYOUT_RETURN", "txn-10", "RESOLVED_IN_XERO"],
      ["FEE", "txn-11", "FAILED"],
    ]);
    expect(xero.items.find((item) => item.stripeId === "txn-11")).toEqual({ kind: "FEE", stripeId: "txn-11", state: "FAILED", stripeDate: "2026-07-01", amountCents: 75, code: "XERO_PERIOD_LOCK_UNEXPLAINED" });
    expect(xero.items.find((item) => item.stripeId === "txn-9")).toEqual({ kind: "FEE", stripeId: "txn-9", state: "NOT_QUEUED", stripeDate: null, amountCents: null });
    expect(xero.items.find((item) => item.stripeId === "payout-2")).toMatchObject({ code: "PAYOUT_FAILED_BEFORE_SEND" });
  });

  it("lists re-dated fees with the date sent and the lock, and held payouts and returns with the next step", () => {
    const xero = withPostings([
      posting("FEE", "txn-1", 190, {}, { stripeDate: "2026-07-01", documentDate: "2026-07-01", redated: false, lockDay: null }),
      posting("FEE", "txn-4", 57, {}, redated),
      posting("PAYOUT", "payout-1", 2810, held),
      posting("PAYOUT_RETURN", "txn-10", 2810, { ...held, responsePayload: { name: "StripeXeroPostingStop" } }),
    ]);
    expect(xero.redatedFees).toEqual({
      title: "Re-dated past a Xero lock: check for a hand-typed twin",
      rows: [{ stripeId: "txn-4", stripeDate: "2026-07-01", amountCents: 57, lockDate: "2026-07-04", sentDated: "2026-07-05" }],
    });
    expect(xero.heldTransfers).toEqual({
      title: "Held: period locked in Xero",
      nextStep: "Unlock the period in Xero and press Retry, or use Resolve in Xero with the hand entry's date and amount in the reason. "
        + "While posting is switched off, Retry cancels it without sending it: enter it in Xero by hand, then use Resolve in Xero.",
      rows: [
        { kind: "PAYOUT", stripeId: "payout-1", stripeDate: "2026-07-03", amountCents: 2810, lockDate: "2026-07-04" },
        // Held by a release that did not record the lock: the row is still listed, with no lock date.
        { kind: "PAYOUT_RETURN", stripeId: "txn-10", stripeDate: "2026-07-01", amountCents: 2810, lockDate: null },
      ],
    });
  });

  it("keeps each section to its own kinds: a transfer is never listed as re-dated, a fee never as held", () => {
    const xero = withPostings([
      // Facts a transfer never carries, and a code a fee never fails with: neither moves section.
      posting("PAYOUT", "payout-1", 2810, {}, redated),
      posting("FEE", "txn-1", 190, held),
      // Resolved in Xero: done, so no longer held.
      posting("PAYOUT_RETURN", "txn-10", 2810, { ...held, manuallyResolvedAt: at(20) }),
    ]);
    expect(xero.redatedFees.rows).toEqual([]);
    expect(xero.heldTransfers.rows).toEqual([]);
    expect(xero.items.filter((item) => item.state !== "NOT_QUEUED").map((item) => [item.stripeId, item.state])).toEqual([["payout-1", "POSTED"], ["txn-1", "FAILED"], ["txn-10", "RESOLVED_IN_XERO"]]);
  });

  it("changes neither the proof nor the verdict", () => {
    const input = scenario();
    const plain = buildStripeClearingReport(input);
    const posted = buildStripeClearingReport({ ...input, xeroPostings: [posting("PAYOUT", "payout-1", 2810, held), posting("FEE", "txn-4", 57, {}, redated)] });
    expect({ ...posted, xero: null }).toEqual({ ...plain, xero: null });
  });
});

describe("group receipt clearing recognition (#4518 finding 8)", () => {
  it("reads the group cash debit as a capture and matches the report to that receipt", async () => {
    const group = memberMoneyEventKeys.groupReceipt("settlement-1");
    const legs = await readStripeClearingLegs({ memberMoneyLine: { findMany: vi.fn().mockResolvedValue([
      { side: "DEBIT", amountCents: 5000, journal: { currency: "NZD", event: { eventKey: group, effectiveAt: at(10) }, reverses: null } },
    ]) } } as never);
    expect(legs[0]?.kind).toBe("CAPTURE");
    const input = scenario();
    const result = buildStripeClearingReport({ ...input, legs, payouts: [],
      transactions: [txn("txn-group", "charge", 5000, 190, { paymentIntentId: "pi-group" })],
      context: { ...input.context, ...journalKeysOfStripeClearingLegs(legs), groupReceiptKeys: new Map([["pi-group", group]]) },
    });
    expect(result.currencies[0]?.journal).toMatchObject({ capturesCents: 5000, otherCents: 0 });
    expect(result.currencies[0]?.listed).toEqual([expect.objectContaining({
      transactionId: "txn-group", class: "MEMBER_CAPTURE_JOURNALLED", category: "FEE_ON_JOURNALLED_ITEM", listedCents: -190,
    })]);
    expect(result.currencies[0]?.journalOnlyLegs).toEqual([]);
    expect(result.currencies[0]?.proof.disagreements).toEqual([]);
    expect(result.currencies[0]?.proof.differenceCents).toBe(0);
  });
});

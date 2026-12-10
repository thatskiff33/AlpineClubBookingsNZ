import { beforeEach, describe, expect, it, vi } from "vitest";

// The builders' modules load the client; the planners never query it. The
// recorder's wiring test drives the journal read, the shares, the posted legs
// and the manifest write through these mocks.
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  loadShares: vi.fn(),
  readBookingChargeLegs: vi.fn(),
  writeExportManifest: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ default: { info: mocks.logInfo, warn: mocks.logWarn, error: mocks.logError, debug: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    memberMoneyJournal: { findMany: mocks.findMany },
    $transaction: (fn: (tx: unknown) => unknown) => fn({}),
  },
}));
vi.mock("@/lib/xero-modification-line-items", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-modification-line-items")),
  loadEditReviewSettledShares: mocks.loadShares,
}));
vi.mock("@/lib/member-money/internal/booking-journal-read", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/booking-journal-read")),
  readBookingChargeLegs: mocks.readBookingChargeLegs,
}));
vi.mock("@/lib/member-money/internal/store", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/store")),
  writeExportManifest: mocks.writeExportManifest,
}));
import { Prisma } from "@prisma/client";
import {
  readItemisedShareSliceEvents,
  readSupplementarySliceEvent,
  recordSupplementaryInvoiceManifest,
} from "@/lib/member-money/internal/supplementary-invoice-manifest";
import { LineAmountTypes, type LineItem } from "xero-node";
import { modificationChangeFeeKey } from "@/lib/booking-ledger-posting-keys";
import { changeFeeLineItem } from "@/lib/xero-modification-line-items";
import { BASELINE_XERO_TAX_RENDERING as BASELINE, xeroLineTax, type XeroTaxRendering } from "@/lib/xero-tax-rendering";
import type { PostedRevenueLeg } from "@/lib/member-money/internal/components";
import { planPrimaryInvoiceUpdate, primaryInvoicePayloadHash } from "@/lib/member-money/internal/primary-invoice-plan";
import {
  confirmBilledSliceDocument,
  planSupplementaryBookingInvoice,
  type SupplementaryInvoicePlanInput,
} from "@/lib/member-money/internal/supplementary-invoice-plan";
import { clubTaxCode } from "@/lib/club-tax-settings";
import { splitTaxInclusiveGross } from "@/lib/member-money";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { sanitizeForJson } from "@/lib/xero-sync";

/** ALP-436 (#4525, Ledger M13): the supplementary invoice's planner and the primary invoice update's. */

const BOOKING = "booking-m13";
const MOD = "mod-1";
const STAY = `booking:${BOOKING}:charge`;
const FEE = modificationChangeFeeKey(MOD);
const EVENT = `modification:${MOD}`;
const TAX = "GST_INCLUSIVE_1500BP";
const mapping = { code: "201", itemCode: "HUT", codeExplicitlyConfigured: true };

const leg = (account: PostedRevenueLeg["account"], chargeIdentity: string, grossCents: number, extra: Partial<PostedRevenueLeg> = {}): PostedRevenueLeg => ({
  account, chargeIdentity, side: grossCents >= 0 ? "CREDIT" : "DEBIT", amountCents: Math.abs(grossCents),
  grossCents: Math.abs(grossCents), netCents: Math.abs(grossCents), taxCents: 0,
  taxCode: TAX, bookingId: BOOKING, lodgeId: "lodge-1", ...extra,
});
const stayLine = (cents: number): LineItem => ({ description: "Extra night", quantity: 1, unitAmount: cents / 100, accountCode: "201" });

function input(overrides: Partial<SupplementaryInvoicePlanInput> = {}): SupplementaryInvoicePlanInput {
  return {
    bookingId: BOOKING,
    anchor: { kind: "MODIFICATION", modificationId: MOD },
    legacyKey: `xero-supplementary:${MOD}`,
    lines: [stayLine(4500), changeFeeLineItem(2000, mapping, BASELINE)],
    taxRendering: BASELINE,
    priceLines: [{ kind: "night" }],
    sliceEvent: { eventKey: EVENT, reversed: false, legs: [leg("BOOKING_REVENUE", STAY, 4500), leg("FEE_REVENUE", FEE, 2000)] },
    postedLegs: [leg("BOOKING_REVENUE", STAY, 14000), leg("BOOKING_REVENUE", STAY, 4500), leg("FEE_REVENUE", FEE, 2000)],
    // The suites before #5473 hold the builders' own lines; the journal's tax has its own below.
    taxOverrides: null,
    ...overrides,
  };
}

describe("planSupplementaryBookingInvoice (ALP-436)", () => {
  it("covers the edit's slice of the stay charge and its own fee whole", () => {
    const plan = planSupplementaryBookingInvoice(input());
    expect(plan).toMatchObject({
      outcome: "COVERED",
      lineTotalCents: 6500,
      coverage: [
        { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500, taxCode: TAX },
        { account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000, taxCode: TAX },
      ],
    });
    expect(plan.payloadHash).toBe(primaryInvoicePayloadHash(input().lines));
    expect(plan.frozenMapping).toMatchObject({
      source: "BUILT", anchor: { kind: "MODIFICATION", modificationId: MOD }, lineAmountTypes: LineAmountTypes.Inclusive,
      componentTaxCodes: [
        { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, taxCode: TAX },
        { account: "FEE_REVENUE", chargeIdentity: FEE, sliceKey: null, taxCode: TAX },
      ],
    });
  });

  it("covers a fee-only invoice when the edit moved no stay money", () => {
    const plan = planSupplementaryBookingInvoice(input({
      lines: [changeFeeLineItem(2000, mapping, BASELINE)],
      sliceEvent: { eventKey: EVENT, reversed: false, legs: [leg("FEE_REVENUE", FEE, 2000)] },
    }));
    expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000 }] });
  });

  it("covers a removed night sent to a separate refund account as booking revenue, freezing that account as sent (#5566)", () => {
    // Hut Fee Refunds mapped to an expense account (#5235): the removed night's
    // line is coded there, the added night's to income. The slice is still the
    // stay charge's BOOKING_REVENUE movement; only the frozen line codes name
    // the provider accounts.
    const removed: LineItem = { description: "Night removed", quantity: 1, unitAmount: -45, accountCode: "480" };
    const lines = [stayLine(9000), removed, changeFeeLineItem(2000, mapping, BASELINE)];
    const plan = planSupplementaryBookingInvoice(input({ lines }));
    expect(plan).toMatchObject({
      outcome: "COVERED",
      coverage: [
        { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500, taxCode: TAX },
        { account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000, taxCode: TAX },
      ],
    });
    expect(plan.frozenMapping).toMatchObject({
      lineCodes: [{ accountCode: "201" }, { accountCode: "480" }, { accountCode: "201" }],
    });
  });

  // #4632: the three treatments a tax period can hold. The sender renders the
  // invoice under the booking's own (its tax anchor: when it was made); the
  // manifest freezes exactly that rendering, and each line's own tax type.
  const TREATMENTS: ReadonlyArray<[string, XeroTaxRendering]> = [
    ["the baseline (registered, OUTPUT2)", BASELINE],
    ["a registered period with another code", { lineAmountTypes: LineAmountTypes.Inclusive, taxType: "OUTPUT3" }],
    ["an unregistered period", { lineAmountTypes: LineAmountTypes.NoTax }],
  ];

  it.each(TREATMENTS)("freezes the treatment the invoice was sent with under %s", (_label, taxRendering) => {
    const lines = [{ ...stayLine(4500), ...xeroLineTax(taxRendering) }, changeFeeLineItem(2000, mapping, taxRendering)];
    const plan = planSupplementaryBookingInvoice(input({ lines, taxRendering }));
    expect(plan.outcome).toBe("COVERED");
    expect(plan.frozenMapping).toMatchObject({
      source: "BUILT",
      taxType: taxRendering.taxType ?? null,
      lineAmountTypes: taxRendering.lineAmountTypes,
      lineCodes: [
        { accountCode: "201", itemCode: null, taxType: taxRendering.taxType ?? null },
        { accountCode: "201", itemCode: "HUT", taxType: taxRendering.taxType ?? null },
      ],
    });
  });

  it("never freezes another treatment than the one it was handed, whatever today's is", () => {
    // A booking made before a change to unregistered keeps registered OUTPUT2
    // for its whole life (#4632, decision A): the sender hands the planner the
    // booking's rendering, and the planner records that, not a default.
    const unregistered: XeroTaxRendering = { lineAmountTypes: LineAmountTypes.NoTax };
    const plan = planSupplementaryBookingInvoice(input({
      lines: [stayLine(4500), changeFeeLineItem(2000, mapping, unregistered)],
      taxRendering: unregistered,
    }));
    expect(plan.frozenMapping).toMatchObject({ taxType: null, lineAmountTypes: LineAmountTypes.NoTax });
    expect(plan.frozenMapping).not.toMatchObject({ lineAmountTypes: LineAmountTypes.Inclusive });
  });

  it("bills a second ask's review closure as a slice, with no fee", () => {
    const closure = `review-close:task-9:line-1`;
    const plan = planSupplementaryBookingInvoice(input({
      anchor: { kind: "SECOND_ASK", modificationId: MOD, taskId: "task-9" },
      lines: [stayLine(3000)],
      sliceEvent: { eventKey: closure, reversed: false, legs: [leg("BOOKING_REVENUE", STAY, 3000)] },
    }));
    expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ chargeIdentity: STAY, sliceKey: closure, coveredCents: 3000 }] });
  });

  it("refuses a fee on a second ask", () => {
    const plan = planSupplementaryBookingInvoice(input({ anchor: { kind: "SECOND_ASK", modificationId: MOD, taskId: "task-9" } }));
    expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "FEE_CENTS" });
  });

  it("records a reduction netted against a fee as a conflict", () => {
    const plan = planSupplementaryBookingInvoice(input({ lines: [stayLine(-1000), changeFeeLineItem(2000, mapping, BASELINE)] }));
    expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED", lineTotalCents: 1000 });
  });

  it.each([
    ["no event", null],
    ["an ambiguous second ask", "AMBIGUOUS" as const],
    ["a reversed event", { eventKey: EVENT, reversed: true, legs: [leg("BOOKING_REVENUE", STAY, 4500), leg("FEE_REVENUE", FEE, 2000)] }],
    ["an event moving another booking's revenue", { eventKey: EVENT, reversed: false, legs: [leg("BOOKING_REVENUE", STAY, 4500), leg("BOOKING_REVENUE", "booking:other:charge", 100), leg("FEE_REVENUE", FEE, 2000)] }],
  ])("refuses %s as COMPONENT_UNUSABLE", (_label, sliceEvent) => {
    expect(planSupplementaryBookingInvoice(input({ sliceEvent }))).toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE" });
  });

  it("refuses stay lines that do not bill the event's movement", () => {
    expect(planSupplementaryBookingInvoice(input({ lines: [stayLine(4400), changeFeeLineItem(2000, mapping, BASELINE)] })))
      .toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
  });

  it("refuses a fee line that differs from the fee the edit posted", () => {
    expect(planSupplementaryBookingInvoice(input({ lines: [stayLine(4500), changeFeeLineItem(2500, mapping, BASELINE)] })))
      .toMatchObject({ outcome: "CONFLICT", reason: "FEE_CENTS" });
  });

  it("refuses an event that moves a fee other than the edit's own", () => {
    const other = modificationChangeFeeKey("mod-0");
    const plan = planSupplementaryBookingInvoice(input({
      sliceEvent: { eventKey: EVENT, reversed: false, legs: [leg("BOOKING_REVENUE", STAY, 4500), leg("FEE_REVENUE", other, 2000)] },
    }));
    expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "FEE_CENTS" });
  });

  describe("an edit whose financial review settled shares before it was sent", () => {
    const CLOSE_A = "review-close:task-a:line-1";
    const CLOSE_B = "review-close:task-b:line-1";
    const shareLine = (cents: number): LineItem => ({ description: "Agreed adjustment", quantity: 1, unitAmount: cents / 100, accountCode: "201" });
    const closure = (eventKey: string, ...legs: PostedRevenueLeg[]) => ({ eventKey, reversed: false, legs });
    const withShares = (overrides: Partial<SupplementaryInvoicePlanInput> = {}) => input({
      lines: [stayLine(4500), shareLine(1500), shareLine(500), changeFeeLineItem(2000, mapping, BASELINE)],
      shareEvents: [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 1500)), closure(CLOSE_B, leg("BOOKING_REVENUE", STAY, 500))],
      ...overrides,
    });

    it("covers the edit's slice, each share's closure as a slice of its own, and the fee", () => {
      expect(planSupplementaryBookingInvoice(withShares())).toMatchObject({
        outcome: "COVERED",
        lineTotalCents: 8500,
        coverage: [
          { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500 },
          { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: CLOSE_A, coveredCents: 1500 },
          { account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: CLOSE_B, coveredCents: 500 },
          { account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000 },
        ],
      });
    });

    it("covers a parked edit whose shares alone explain the stay lines", () => {
      expect(planSupplementaryBookingInvoice(withShares({
        lines: [shareLine(1500), changeFeeLineItem(2000, mapping, BASELINE)],
        sliceEvent: { eventKey: EVENT, reversed: false, legs: [leg("FEE_REVENUE", FEE, 2000)] },
        shareEvents: [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 1500))],
      }))).toMatchObject({ outcome: "COVERED", coverage: [{ sliceKey: CLOSE_A, coveredCents: 1500 }, { account: "FEE_REVENUE" }] });
    });

    it("records the share's slice as STAY_CENTS when the closure is not read", () => {
      expect(planSupplementaryBookingInvoice(withShares({ shareEvents: [] }))).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
    });

    it.each([
      ["a share with no closure", [null]],
      ["a share whose task closed twice", ["AMBIGUOUS" as const]],
      // ALP-753: the lines still add up to both closures, so only the reversal refuses it.
      ["a share whose closure the journal reversed", [{ ...closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 1500)), reversed: true }, closure(CLOSE_B, leg("BOOKING_REVENUE", STAY, 500))]],
      ["a closure moving another booking's revenue", [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 2000), leg("BOOKING_REVENUE", "booking:other:charge", 100))]],
    ])("refuses %s as COMPONENT_UNUSABLE", (_label, shareEvents) => {
      expect(planSupplementaryBookingInvoice(withShares({ shareEvents }))).toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE" });
    });

    it("refuses a closure that moves a fee", () => {
      expect(planSupplementaryBookingInvoice(withShares({
        shareEvents: [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 2000), leg("FEE_REVENUE", FEE, 100))],
      }))).toMatchObject({ outcome: "CONFLICT", reason: "FEE_CENTS" });
    });

    it("refuses a give-back share netted against the edit's charge", () => {
      expect(planSupplementaryBookingInvoice(withShares({
        lines: [stayLine(4500), shareLine(-1500), changeFeeLineItem(2000, mapping, BASELINE)],
        shareEvents: [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, -1500))],
      }))).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED" });
    });

    it("never reads shares into a second ask", () => {
      const plan = planSupplementaryBookingInvoice(input({
        anchor: { kind: "SECOND_ASK", modificationId: MOD, taskId: "task-9" },
        lines: [stayLine(3000)],
        sliceEvent: closure("review-close:task-9:line-1", leg("BOOKING_REVENUE", STAY, 3000)),
        shareEvents: [closure(CLOSE_A, leg("BOOKING_REVENUE", STAY, 1500))],
      }));
      expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ sliceKey: "review-close:task-9:line-1", coveredCents: 3000 }] });
    });
  });

  it("refuses a fee a later event has since moved", () => {
    const plan = planSupplementaryBookingInvoice(input({
      postedLegs: [leg("BOOKING_REVENUE", STAY, 18500), leg("FEE_REVENUE", FEE, 2000), leg("FEE_REVENUE", FEE, -500)],
    }));
    expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "FEE_CENTS" });
  });
});

/**
 * #5473: the journal's GST on a supplementary invoice. The booking's primary
 * invoice billed 80.00 + 80.00 + 40.00 (26.09 of journal tax); an edit raised
 * the stay to 240.00. The edit's event corrects the whole 200.00 stay charge
 * (−26.09) and charges 240.00 again (31.30): its slice is 40.00 carrying 5.21,
 * where a 40.00 line's own GST at the rate is 5.22.
 */
describe("the journal's GST on a supplementary invoice (#5473)", () => {
  const treatment = { registered: true as const, rateBasisPoints: 1500, taxCode: clubTaxCode(1500), xeroTaxType: "OUTPUT2" };
  /** A leg as the journal posts it, split at 15%: a negative gross posts as a debit. */
  const taxedLeg = (account: PostedRevenueLeg["account"], chargeIdentity: string, grossCents: number): PostedRevenueLeg => {
    const split = splitTaxInclusiveGross(Math.abs(grossCents), treatment)!;
    return leg(account, chargeIdentity, grossCents, { amountCents: split.netCents, netCents: split.netCents, taxCents: split.taxCents, taxCode: split.taxCode });
  };
  const taxedLine = (description: string, cents: number): LineItem => ({ description, quantity: 1, unitAmount: cents / 100, taxType: "OUTPUT2", accountCode: "201" });
  const editUp = { eventKey: EVENT, reversed: false, legs: [taxedLeg("BOOKING_REVENUE", STAY, -20_000), taxedLeg("BOOKING_REVENUE", STAY, 24_000), taxedLeg("FEE_REVENUE", FEE, 2000)] };
  const taxed = (over: Partial<SupplementaryInvoicePlanInput> = {}) => input({
    lines: [taxedLine("Extra night", 4000), changeFeeLineItem(2000, mapping, BASELINE)],
    sliceEvent: editUp,
    postedLegs: [taxedLeg("BOOKING_REVENUE", STAY, 20_000), ...editUp.legs],
    taxOverrides: "ON",
    ...over,
  });
  const lineTax = (lines: LineItem[]) => lines.map((line) => providerAmountToCents(line.taxAmount));

  it("carries the slice's journal tax on the stay line and the fee's on the fee line", () => {
    const plan = planSupplementaryBookingInvoice(taxed());
    expect(plan.outcome).toBe("COVERED");
    expect(splitTaxInclusiveGross(4000, treatment)!.taxCents).toBe(522); // the line's own GST at the rate
    expect(lineTax(plan.lines)).toEqual([521, splitTaxInclusiveGross(2000, treatment)!.taxCents]);
    expect(plan.lines.map((line) => ({ ...line, taxAmount: undefined }))).toEqual(taxed().lines.map((line) => ({ ...line, taxAmount: undefined })));
    expect(plan.payloadHash).toBe(primaryInvoicePayloadHash(plan.lines));
    // The slice documents' own method, never the primary invoice's proportional share.
    expect(plan.frozenMapping.taxAllocation).toEqual({ method: "JOURNAL_LINE_SPLIT", lineTaxCents: [521, 261] });
  });

  it("shares the slice's tax across the stay lines only, each within a cent of its own GST, signed on a removed night", () => {
    const lines = [taxedLine("Night added", 9000), changeFeeLineItem(2000, mapping, BASELINE), taxedLine("Night removed", -5000)];
    const plan = planSupplementaryBookingInvoice(taxed({ lines }));
    // Own splits 11.74 and −6.52 sum to 5.22; the journal's 5.21 takes the cent from −6.52, rounded furthest up.
    expect(lineTax(plan.lines)).toEqual([1174, 261, -653]);
  });

  /**
   * #5473 review: an edit that swaps nights nets large lines to a small slice.
   * Shared in proportion to the net, the figure's rounding is multiplied by
   * line over net; each line instead takes its own GST and only the residual
   * moves, a cent at most.
   */
  describe("an edit that adds and removes nights", () => {
    const swap = (fromCents: number, toCents: number, lineCents: number[]) => planSupplementaryBookingInvoice(taxed({
      lines: lineCents.map((cents) => taxedLine(cents < 0 ? "Night removed" : "Night added", cents)),
      sliceEvent: { eventKey: EVENT, reversed: false, legs: [taxedLeg("BOOKING_REVENUE", STAY, -fromCents), taxedLeg("BOOKING_REVENUE", STAY, toCents)] },
      postedLegs: [],
    }));
    const own = (cents: number) => (cents < 0 ? -1 : 1) * splitTaxInclusiveGross(Math.abs(cents), treatment)!.taxCents;

    it.each([
      // 200.06 to 201.06 as +51.00 and −50.00: 0.14 of GST, shared in proportion 7.14 and −7.00.
      { from: 20_006, to: 20_106, lines: [5100, -5000], expected: [666, -652] },
      // 200.05 to 205.05 as +105.00 and −100.00: 0.66, shared in proportion 13.86 and −13.20.
      { from: 20_005, to: 20_505, lines: [10_500, -10_000], expected: [1370, -1304] },
      // 200.06 to 200.07 as +50.01 and −50.00: 0.01, shared in proportion 50.01 and −50.00.
      { from: 20_006, to: 20_007, lines: [5001, -5000], expected: [653, -652] },
    ])("puts $expected on $lines when the stay goes from $from to $to", ({ from, to, lines, expected }) => {
      const plan = swap(from, to, lines);
      expect(plan.outcome).toBe("COVERED");
      expect(lineTax(plan.lines)).toEqual(expected);
      const journal = splitTaxInclusiveGross(to, treatment)!.taxCents - splitTaxInclusiveGross(from, treatment)!.taxCents;
      expect(expected.reduce((sum, cents) => sum + cents, 0)).toBe(journal);
      for (const [index, cents] of lines.entries()) expect(Math.abs(expected[index]! - own(cents))).toBeLessThanOrEqual(1);
    });

    it("is TAX_CENTS, sending the builders' lines, when the journal's tax is more than a cent a line from the lines' own GST", () => {
      const lines = [taxedLine("Night added", 5100), taxedLine("Night removed", -5000)];
      // A stay leg recording 0.03 more tax than its split: four cents of residual over two lines.
      const event = { eventKey: EVENT, reversed: false, legs: [taxedLeg("BOOKING_REVENUE", STAY, -20_006), { ...taxedLeg("BOOKING_REVENUE", STAY, 20_106), taxCents: 2626, netCents: 17_480, amountCents: 17_480 }] };
      const plan = planSupplementaryBookingInvoice(taxed({ lines, sliceEvent: event }));
      expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS" });
      expect(plan.lines).toEqual(lines);
    });
  });

  /**
   * #5473 delta review: nights swapped at one price move the stay charge by
   * nothing, so the edit's event covers no stay slice and the journal records no
   * stay rate of its own. The stay lines still take their own GST, at the rate
   * the fee was charged at, and net to the journal's nothing.
   */
  describe("a fee invoice whose edit swaps nights at one price", () => {
    const swapWithFee = (lineCents: number[], over: Partial<SupplementaryInvoicePlanInput> = {}) => {
      const event = { eventKey: EVENT, reversed: false, legs: [taxedLeg("BOOKING_REVENUE", STAY, -20_000), taxedLeg("BOOKING_REVENUE", STAY, 20_000), taxedLeg("FEE_REVENUE", FEE, 2000)] };
      return planSupplementaryBookingInvoice(taxed({
        lines: [...lineCents.map((cents) => taxedLine(cents < 0 ? "Night removed" : "Night added", cents)), changeFeeLineItem(2000, mapping, BASELINE)],
        sliceEvent: event,
        postedLegs: [taxedLeg("BOOKING_REVENUE", STAY, 20_000), ...event.legs],
        ...over,
      }));
    };

    it.each([
      { lines: [-5000, 5000], expected: [-652, 652, 261] },
      { lines: [5000, -5000], expected: [652, -652, 261] },
      { lines: [-5000, 2500, 2500], expected: [-652, 326, 326, 261] },
      // Own splits −13.04 and 3 × 4.35 leave a cent over the journal's nothing: it comes off the line rounded furthest up.
      { lines: [-10_000, 3333, 3333, 3334], expected: [-1305, 435, 435, 435, 261] },
    ])("covers the fee and puts $expected on $lines and the fee line", ({ lines, expected }) => {
      const plan = swapWithFee(lines);
      expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000 }] });
      expect(lineTax(plan.lines)).toEqual(expected);
      // The stay lines' GST nets to nothing, as the journal's stay tax did; the document's GST is the fee's.
      expect(expected.reduce((sum, cents) => sum + cents, 0)).toBe(splitTaxInclusiveGross(2000, treatment)!.taxCents);
      expect(plan.frozenMapping.taxAllocation).toEqual({ method: "JOURNAL_LINE_SPLIT", lineTaxCents: expected });
    });

    it("still refuses stay lines whose own GST is more than a cent a line from the journal's nothing", () => {
      // 8 × 0.03 hold no GST of their own and −0.24 holds 0.03: three cents nothing can take.
      const plan = swapWithFee([-24, 3, 3, 3, 3, 3, 3, 3, 3]);
      expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS" });
      expect(plan.lines.every((line) => line.taxAmount === undefined)).toBe(true);
    });
  });

  it("bills a second ask's closure with its own tax and no fee", () => {
    const closure = { eventKey: "review-close:task-9:line-1", reversed: false, legs: [taxedLeg("BOOKING_REVENUE", STAY, -20_000), taxedLeg("BOOKING_REVENUE", STAY, 23_000)] };
    const plan = planSupplementaryBookingInvoice(taxed({ anchor: { kind: "SECOND_ASK", modificationId: MOD, taskId: "task-9" }, lines: [taxedLine("Further amount", 3000)], sliceEvent: closure }));
    expect(lineTax(plan.lines)).toEqual([splitTaxInclusiveGross(23_000, treatment)!.taxCents - splitTaxInclusiveGross(20_000, treatment)!.taxCents]);
  });

  it("sends the builders' lines byte for byte when paused, unregistered or in conflict", () => {
    const paused = planSupplementaryBookingInvoice(taxed({ taxOverrides: "PAUSED" }));
    expect(paused.lines).toEqual(taxed().lines);
    expect(paused).toMatchObject({ outcome: "COVERED", frozenMapping: { taxAllocation: "PAUSED" } });
    expect(paused.payloadHash).toBe(primaryInvoicePayloadHash(taxed().lines));

    const noTax = { lineAmountTypes: LineAmountTypes.NoTax } as XeroTaxRendering;
    const unregistered = planSupplementaryBookingInvoice(taxed({ taxRendering: noTax, lines: [stayLine(4000), changeFeeLineItem(2000, mapping, noTax)] }));
    expect(unregistered).toMatchObject({ outcome: "COVERED" });
    expect(unregistered.lines.every((line) => line.taxAmount === undefined)).toBe(true);
    expect(unregistered.frozenMapping).not.toHaveProperty("taxAllocation");

    const conflict = planSupplementaryBookingInvoice(taxed({ lines: [taxedLine("Extra night", 3900), changeFeeLineItem(2000, mapping, BASELINE)] }));
    expect(conflict).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
    expect(conflict.lines.every((line) => line.taxAmount === undefined)).toBe(true);
  });

  it("is TAX_CENTS, sending the builders' lines, when the journal records no tax code or its tax cannot be shared", () => {
    const untaxed = { ...editUp, legs: editUp.legs.map((l) => (l.account === "BOOKING_REVENUE" ? { ...l, taxCode: null } : l)) };
    const noCode = planSupplementaryBookingInvoice(taxed({ sliceEvent: untaxed }));
    expect(noCode).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS" });
    expect(noCode.lines).toEqual(taxed().lines);

    const tooMuch = { ...editUp, legs: [...editUp.legs.slice(0, 1), { ...editUp.legs[1]!, taxCents: 9_000 }, editUp.legs[2]!] };
    expect(planSupplementaryBookingInvoice(taxed({ sliceEvent: tooMuch }))).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS" });
  });

  describe("confirmBilledSliceDocument", () => {
    const plan = () => planSupplementaryBookingInvoice(taxed());
    const replan = (lines: LineItem[]) => planSupplementaryBookingInvoice(taxed({ lines, taxOverrides: null }));
    const stored = (lines: LineItem[]) => sanitizeForJson(lines) as unknown as LineItem[];
    /** Each line's own GST at the rate, as the stand-in returns a create without `TaxAmount`. */
    const xeroOwn = (lines: LineItem[]) => lines.map((line) => ({ ...line, taxAmount: splitTaxInclusiveGross(Math.round((line.unitAmount ?? 0) * 100), treatment)!.taxCents / 100 }));

    it("keeps the plan when Xero returns the tax it was sent", () => {
      const sent = plan().lines;
      expect(confirmBilledSliceDocument(plan(), { sent, billed: stored(sent), earlierAttempts: [], replan })).toEqual(plan());
    });

    it("keeps the known earlier request even when Xero's own GST agrees with the resend", () => {
      const first = stored([taxedLine("Extra night", 1000), taxedLine("Extra night", 3000), changeFeeLineItem(2000, mapping, BASELINE)]);
      const current = planSupplementaryBookingInvoice(taxed({ lines: first }));
      const billed = xeroOwn(first);
      expect(lineTax(current.lines)).toEqual(lineTax(billed));
      const confirmed = confirmBilledSliceDocument(current, { sent: current.lines, billed, earlierAttempts: [{ lines: first, outcome: "RAISED" }], replan });
      expect(confirmed).toMatchObject({ outcome: "COVERED", lines: first, payloadHash: primaryInvoicePayloadHash(first), frozenMapping: { taxAllocation: "EARLIER_ATTEMPT" } });
    });

    it("is TAX_CENTS, recording the lines sent, when Xero changed a line's tax and no earlier attempt explains it", () => {
      const sent = plan().lines;
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(sent), earlierAttempts: [], replan });
      expect(confirmed).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", frozenMapping: { componentTaxCodes: [] } });
      expect(confirmed.payloadHash).toBe(primaryInvoicePayloadHash(sent));
    });

    it("is TAX_CENTS when the journal's tax moved between the send and the record", () => {
      const sentEarlier = plan().lines.map((line, index) => (index === 0 ? { ...line, taxAmount: 5.22 } : line));
      const confirmed = confirmBilledSliceDocument(plan(), { sent: sentEarlier, billed: stored(sentEarlier), earlierAttempts: [], replan });
      expect(confirmed).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", payloadHash: primaryInvoicePayloadHash(sentEarlier) });
      // The re-plan's allocation (5.21) is not what the lines sent carry (5.22), so it is not frozen beside them.
      expect(plan().frozenMapping).toHaveProperty("taxAllocation");
      expect(confirmed.frozenMapping).not.toHaveProperty("taxAllocation");
    });

    it("holds the reply to the lines sent when an earlier attempt sent tax the reply does not hold: Xero changed one attempt's tax or the other's (#5473 review)", () => {
      // An earlier attempt at 5.20 whose reply was lost, a resend at 5.21, and Xero answers 5.22: neither attempt's tax.
      const sent = plan().lines;
      const first = stored(sent.map((line, index) => (index === 0 ? { ...line, taxAmount: 5.2 } : line)));
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(sent), earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }], replan });
      expect(confirmed).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", problem: expect.not.stringContaining("is unknown") });
      expect(confirmed.payloadHash).toBe(primaryInvoicePayloadHash(sent));
    });

    it("reads the earlier attempts oldest first: Xero keeps the document the first request under the key raised", () => {
      // Two paused attempts raised the document between them; the manifest is the first one's lines, though both explain the reply.
      const sent = plan().lines;
      const oldest = stored(taxed().lines.map((line) => ({ ...line, description: `${line.description} (first)` })));
      const newer = stored(taxed().lines);
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(sent), earlierAttempts: [{ lines: newer, outcome: "RAISED" }, { lines: oldest, outcome: "RAISED" }], replan: (lines) => ({ ...replan(lines), lines }) });
      expect(confirmed.lines).toEqual(oldest);
    });

    it("records a replay from the stored lines of an earlier attempt known to have raised the document, never re-allocated", () => {
      // The first attempt went while paused, with no tax; Xero kept that document and answers this one with it.
      const first = stored(taxed().lines);
      const sent = plan().lines;
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(sent), earlierAttempts: [{ lines: first, outcome: "RAISED" }], replan });
      expect(confirmed).toMatchObject({ outcome: "COVERED", frozenMapping: { taxAllocation: "EARLIER_ATTEMPT" } });
      expect(confirmed.lines).toEqual(first);
      expect(confirmed.payloadHash).toBe(primaryInvoicePayloadHash(first));
    });

    it("is TAX_CENTS, never plainly covered, when the untaxed earlier attempt's outcome is unknown and Xero holds 5.22 where 5.21 was sent (#5473 review)", () => {
      // A lost reply while paused: either that attempt raised the document and 5.22 is Xero's own, or this one did and Xero changed 5.21.
      const first = stored(taxed().lines);
      const sent = plan().lines;
      const billed = xeroOwn(sent);
      expect([lineTax(sent)[0], lineTax(billed)[0]]).toEqual([521, 522]);
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed, earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }], replan });
      expect(confirmed).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", problem: expect.stringContaining("is unknown"), frozenMapping: { componentTaxCodes: [] } });
      expect(confirmed.lines).toEqual(sent);
      expect(confirmed.payloadHash).toBe(primaryInvoicePayloadHash(sent));
      // An attempt known to have raised it, beside the unknown one, is the evidence the unknown one lacks.
      expect(confirmBilledSliceDocument(plan(), { sent, billed, earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }, { lines: first, outcome: "RAISED" }], replan }))
        .toMatchObject({ outcome: "COVERED", frozenMapping: { taxAllocation: "EARLIER_ATTEMPT" } });
      // A reply whose tax equals the journal's is no difference at all: the plan stands.
      expect(confirmBilledSliceDocument(plan(), { sent, billed: stored(sent), earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }], replan })).toEqual(plan());
    });

    it("never reads a refused earlier attempt as the document: Xero changing the tax sent is the plain TAX_CENTS conflict", () => {
      const first = stored(taxed().lines);
      const sent = plan().lines;
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(sent), earlierAttempts: [{ lines: first, outcome: "REFUSED" }], replan });
      expect(confirmed).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", problem: expect.not.stringContaining("is unknown") });
      expect(confirmed.payloadHash).toBe(primaryInvoicePayloadHash(sent));
    });

    it("records a paused send's replay of an earlier taxed attempt from that attempt's lines, though its outcome is unknown: the reply holds exactly its tax", () => {
      const first = stored(plan().lines);
      const pausedPlan = planSupplementaryBookingInvoice(taxed({ taxOverrides: "PAUSED" }));
      const confirmed = confirmBilledSliceDocument(pausedPlan, { sent: pausedPlan.lines, billed: first, earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }], replan });
      expect(confirmed).toMatchObject({ outcome: "COVERED", frozenMapping: { taxAllocation: "EARLIER_ATTEMPT" } });
      expect(lineTax(confirmed.lines)).toEqual([521, 261]);
    });

    it("records an untaxed attempt of unknown outcome as the document when the reply bills its lines, not the lines sent", () => {
      // Xero never re-splits lines: a reply billing the earlier attempt's one line where two were sent is that attempt's document.
      const sent = plan().lines;
      const total = sent.reduce((cents, line) => cents + Math.round((line.unitAmount ?? 0) * 100), 0);
      const first = stored([{ ...taxed().lines[0]!, unitAmount: total / 100 }]);
      const confirmed = confirmBilledSliceDocument(plan(), { sent, billed: xeroOwn(first), earlierAttempts: [{ lines: first, outcome: "UNKNOWN" }], replan });
      expect(confirmed.frozenMapping.taxAllocation).toBe("EARLIER_ATTEMPT");
      expect(confirmed.lines).toEqual(first);
    });

    it("is STAY_CENTS when Xero's document bills other lines", () => {
      const sent = plan().lines;
      const billed = [{ ...sent[0]!, unitAmount: 39 }, sent[1]!];
      expect(confirmBilledSliceDocument(plan(), { sent, billed, earlierAttempts: [], replan })).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
    });
  });
});

describe("planPrimaryInvoiceUpdate (ALP-436)", () => {
  const lines = [stayLine(14000)];
  const primary = { id: "manifest-1", outcome: "COVERED" as const, lineTotalCents: 14000, providerInvoiceId: "inv-1" };
  const update = (overrides: Partial<Parameters<typeof planPrimaryInvoiceUpdate>[0]> = {}) => planPrimaryInvoiceUpdate({
    legacyKey: "update-key", providerInvoiceId: "inv-1", lines, lineAmountTypes: LineAmountTypes.Inclusive, providerTotalCents: 14000, primary, ...overrides,
  });

  it("plans nothing without a primary manifest", () => {
    expect(update({ primary: null })).toBeNull();
  });

  it("matches a same-total update of the primary invoice, freezing the provider's line amount types", () => {
    expect(update()).toMatchObject({
      outcome: "COVERED", legacyKey: "update-key", lineTotalCents: 14000, payloadHash: primaryInvoicePayloadHash(lines),
      frozenMapping: { source: "UPDATED_FROM_PROVIDER", primaryManifestId: "manifest-1", lineAmountTypes: LineAmountTypes.Inclusive },
    });
  });

  // #4632: the update copies every line of the issued invoice, tax type and
  // all, and keeps the basis it was issued under; the manifest freezes those.
  it.each([
    ["the baseline (registered, OUTPUT2)", LineAmountTypes.Inclusive, "OUTPUT2"],
    ["a registered period with another code", LineAmountTypes.Inclusive, "OUTPUT3"],
    ["an unregistered period", LineAmountTypes.NoTax, undefined],
  ] as const)("freezes the basis and each line's tax type the update was sent with under %s", (_label, lineAmountTypes, taxType) => {
    const sent = [{ ...stayLine(14000), ...(taxType === undefined ? {} : { taxType }) }];
    expect(update({ lines: sent, lineAmountTypes })).toMatchObject({
      outcome: "COVERED",
      frozenMapping: { lineAmountTypes, lineCodes: [{ accountCode: "201", itemCode: null, taxType: taxType ?? null }] },
    });
  });

  it.each([
    ["discounted", { ...stayLine(14000), discountRate: 10, lineAmount: 126 }, LineAmountTypes.Inclusive, 12600],
    ["exclusive tax", { ...stayLine(14000), lineAmount: 140, taxAmount: 21 }, LineAmountTypes.Exclusive, 16100],
  ])("uses the provider total for %s lines", (_label, line, lineAmountTypes, providerTotalCents) => {
    expect(update({ lines: [line], lineAmountTypes, providerTotalCents }))
      .toMatchObject({ outcome: "CONFLICT", reason: "PRIMARY_UNMATCHED", lineTotalCents: providerTotalCents });
  });

  it.each([
    ["another invoice", { providerInvoiceId: "inv-2" }, {}],
    ["a conflicted primary", {}, { outcome: "CONFLICT" as const }],
    ["a changed total", { lines: [stayLine(15000)], providerTotalCents: 15000 }, {}],
  ])("records %s as PRIMARY_UNMATCHED", (_label, overrides, primaryOverrides) => {
    expect(update({ ...overrides, primary: { ...primary, ...primaryOverrides } }))
      .toMatchObject({ outcome: "CONFLICT", reason: "PRIMARY_UNMATCHED" });
  });
});

describe("readSupplementarySliceEvent (ALP-436)", () => {
  const anchor = { kind: "SECOND_ASK" as const, modificationId: MOD, taskId: "task_%\\1" };
  const journal = (eventKey: string, reversed = false) => ({ event: { eventKey }, reversedBy: reversed ? { id: "reversal" } : null, lines: [] });
  const read = (journals: ReturnType<typeof journal>[]) => {
    const findMany = vi.fn().mockResolvedValue(journals);
    const db = { memberMoneyJournal: { findMany } } as unknown as Pick<Prisma.TransactionClient, "memberMoneyJournal">;
    return { findMany, db };
  };

  it("matches task IDs literally, escaping SQL wildcard and escape characters", async () => {
    const { db, findMany } = read([]);
    await readSupplementarySliceEvent(db, BOOKING, anchor);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { event: { eventKey: { startsWith: String.raw`review-close:task\_\%\\1:` } }, reversesJournalId: null },
    }));
  });

  it("selects the one live closure after an earlier closure was reversed", async () => {
    const { db } = read([journal("review-close:task:old", true), journal("review-close:task:live")]);
    await expect(readSupplementarySliceEvent(db, BOOKING, anchor)).resolves.toMatchObject({ eventKey: "review-close:task:live", reversed: false });
  });

  it("refuses multiple live closures and ignores fully reversed closures", async () => {
    await expect(readSupplementarySliceEvent(read([journal("one"), journal("two")]).db, BOOKING, anchor)).resolves.toBe("AMBIGUOUS");
    await expect(readSupplementarySliceEvent(read([journal("old", true)]).db, BOOKING, anchor)).resolves.toBeNull();
  });

  it("reads the one live closure of each itemised share's task for an edit, and none for a second ask", async () => {
    const findMany = vi.fn()
      .mockResolvedValueOnce([journal("review-close:a:old", true), journal("review-close:a:live")])
      .mockResolvedValueOnce([]);
    const db = { memberMoneyJournal: { findMany } } as unknown as Pick<Prisma.TransactionClient, "memberMoneyJournal">;
    await expect(readItemisedShareSliceEvents(db, BOOKING, { kind: "MODIFICATION", modificationId: MOD }, ["a", "b"]))
      .resolves.toEqual([expect.objectContaining({ eventKey: "review-close:a:live" }), null]);
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { event: { eventKey: { startsWith: "review-close:b:" } }, reversesJournalId: null },
    }));
    await expect(readItemisedShareSliceEvents(db, BOOKING, anchor, ["a"])).resolves.toEqual([]);
    await expect(readItemisedShareSliceEvents(db, BOOKING, { kind: "MODIFICATION", modificationId: MOD }, [])).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("keeps a reversed modification visible so its planner can refuse it", async () => {
    await expect(readSupplementarySliceEvent(read([journal(EVENT, true)]).db, BOOKING, { kind: "MODIFICATION", modificationId: MOD }))
      .resolves.toMatchObject({ eventKey: EVENT, reversed: true });
  });
});

describe("recordSupplementaryInvoiceManifest (ALP-436)", () => {
  // Review task T settled a 1500 charge against edit E: its closure moved the
  // stay charge by 1500. The journal and the settled-share table both hold it
  // in every case below; only what the sent lines itemise differs.
  const CLOSE_T = "review-close:task-t:line-1";
  const journals: Record<string, { event: { eventKey: string }; reversedBy: null; lines: PostedRevenueLeg[] }> = {
    // At 15%: 45.00 carries 5.87 of GST and the 20.00 fee 2.61.
    [EVENT]: { event: { eventKey: EVENT }, reversedBy: null, lines: [leg("BOOKING_REVENUE", STAY, 4500, { netCents: 3913, taxCents: 587 }), leg("FEE_REVENUE", FEE, 2000, { netCents: 1739, taxCents: 261 })] },
    [CLOSE_T]: { event: { eventKey: CLOSE_T }, reversedBy: null, lines: [leg("BOOKING_REVENUE", STAY, 1500)] },
  };
  const singleLine = (cents: number): LineItem => ({ description: "Booking modification - price adjustment (Booking booking-)", quantity: 1, unitAmount: cents / 100, taxType: "OUTPUT2", accountCode: "201" });
  const shareLine = (cents: number): LineItem => ({ description: "Agreed adjustment", quantity: 1, unitAmount: cents / 100, accountCode: "201" });
  const record = (overrides: Partial<Parameters<typeof recordSupplementaryInvoiceManifest>[0]>) => {
    // Sent as built and returned as sent, unless a case says otherwise.
    const lines = overrides.lines ?? [stayLine(4500), changeFeeLineItem(2000, mapping, BASELINE)];
    return recordSupplementaryInvoiceManifest({
      bookingId: BOOKING,
      anchor: { kind: "MODIFICATION", modificationId: MOD },
      legacyKey: `xero-supplementary:${MOD}`,
      lines,
      taxRendering: BASELINE,
      priceLines: { source: "STORED", shareCount: 0 },
      itemisedShareTaskIds: [],
      providerInvoiceId: "inv-1",
      taxOverrides: null,
      sentLines: lines,
      billedLines: lines,
      earlierAttempts: [],
      ...overrides,
    });
  };
  const written = () => mocks.writeExportManifest.mock.calls.at(-1)?.[1];

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.findMany.mockImplementation(async ({ where }: { where: { event: { eventKey: string | { startsWith: string } } } }) => {
      const key = where.event.eventKey;
      return Object.values(journals).filter(({ event }) =>
        typeof key === "string" ? event.eventKey === key : event.eventKey.startsWith(key.startsWith));
    });
    mocks.loadShares.mockResolvedValue([{ taskId: "task-t", sign: 1, amountCents: 1500, note: null }]);
    mocks.readBookingChargeLegs.mockResolvedValue([
      leg("BOOKING_REVENUE", STAY, 14000), leg("BOOKING_REVENUE", STAY, 4500), leg("FEE_REVENUE", FEE, 2000, { netCents: 1739, taxCents: 261 }), leg("BOOKING_REVENUE", STAY, 1500),
    ]);
    mocks.writeExportManifest.mockResolvedValue("WRITTEN");
  });

  it("covers an itemised settled share as its own slice", async () => {
    await record({ lines: [stayLine(4500), shareLine(1500), changeFeeLineItem(2000, mapping, BASELINE)], priceLines: { source: "STORED", shareCount: 1 }, itemisedShareTaskIds: ["task-t"] });
    expect(written()).toMatchObject({
      documentRole: "SUPPLEMENTARY_BOOKING_INVOICE",
      outcome: "COVERED",
      coverage: [
        { account: "BOOKING_REVENUE", sliceKey: EVENT, coveredCents: 4500 },
        { account: "BOOKING_REVENUE", sliceKey: CLOSE_T, coveredCents: 1500 },
        { account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000 },
      ],
    });
  });

  it("covers the single fallback line as the edit's own slice and fee, never the share it did not bill", async () => {
    // E's lines total 4500; T settled after the operation was claimed and the
    // figures were withheld, so 4500 + 1500 != 4500 and the sender fell back.
    await record({
      lines: [singleLine(4500), changeFeeLineItem(2000, mapping, BASELINE)],
      priceLines: { source: "FALLBACK_SINGLE_LINE", reason: "STORED_LINES_DO_NOT_SUM", shareCount: 0 },
      itemisedShareTaskIds: [],
    });
    expect(written()).toMatchObject({ outcome: "COVERED", reason: null });
    expect(written()?.coverage).toEqual([
      expect.objectContaining({ account: "BOOKING_REVENUE", sliceKey: EVENT, coveredCents: 4500 }),
      expect.objectContaining({ account: "FEE_REVENUE", chargeIdentity: FEE, coveredCents: 2000 }),
    ]);
  });

  it("covers an invoice whose lines were built before a share settled, and leaves the share to its own document", async () => {
    await record({ priceLines: { source: "STORED", shareCount: 0 }, itemisedShareTaskIds: [] });
    expect(written()).toMatchObject({ outcome: "COVERED" });
    expect(written()?.coverage.map((row: { sliceKey?: string }) => row.sliceKey)).not.toContain(CLOSE_T);
  });

  it("lets the later second ask for that share cover its closure, a slice no edit manifest claimed", async () => {
    await record({ itemisedShareTaskIds: [] });
    const editSlices = written()?.coverage.map((row: { sliceKey?: string }) => row.sliceKey);
    await record({
      anchor: { kind: "SECOND_ASK", modificationId: MOD, taskId: "task-t" },
      legacyKey: "review-task:task-t:supplementary-shortfall-invoice:1500:0:v1",
      lines: [singleLine(1500)],
      priceLines: { source: "FALLBACK_SINGLE_LINE", reason: "SECOND_ASK", shareCount: 0 },
      providerInvoiceId: "inv-2",
    });
    expect(written()).toMatchObject({ outcome: "COVERED", coverage: [{ account: "BOOKING_REVENUE", sliceKey: CLOSE_T, coveredCents: 1500 }] });
    expect(editSlices).not.toContain(CLOSE_T);
  });

  it("records the treatment the sender handed it, for each treatment a period can hold (#4632)", async () => {
    for (const taxRendering of [BASELINE, { lineAmountTypes: LineAmountTypes.Inclusive, taxType: "OUTPUT3" }, { lineAmountTypes: LineAmountTypes.NoTax }] as XeroTaxRendering[]) {
      await record({ lines: [{ ...stayLine(4500), ...xeroLineTax(taxRendering) }, changeFeeLineItem(2000, mapping, taxRendering)], taxRendering });
      expect(written()).toMatchObject({
        outcome: "COVERED",
        frozenMapping: { taxType: taxRendering.taxType ?? null, lineAmountTypes: taxRendering.lineAmountTypes },
      });
    }
  });

  it("re-plans under the mode the send used and records the journal's tax it sent (#5473)", async () => {
    const built = [stayLine(4500), changeFeeLineItem(2000, mapping, BASELINE)];
    const sent = [{ ...built[0]!, taxAmount: 5.87 }, { ...built[1]!, taxAmount: 2.61 }]; // the edit's event's own tax
    await record({ lines: built, taxOverrides: "ON", sentLines: sent, billedLines: sent });
    expect(written()).toMatchObject({ outcome: "COVERED", payloadHash: primaryInvoicePayloadHash(sent), frozenMapping: { taxAllocation: { lineTaxCents: [587, 261] } } });

    // The journal's tax moved after the send: the lines sent no longer carry it.
    const stale = sent.map((line, index) => (index === 0 ? { ...line, taxAmount: 0.01 } : line));
    await record({ lines: built, taxOverrides: "ON", sentLines: stale, billedLines: stale });
    expect(written()).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", payloadHash: primaryInvoicePayloadHash(stale), coverage: [] });

    // Xero answered with an earlier attempt's document, sent with no tax: recorded from its stored lines.
    const xeroOwn = sent.map((line) => ({ ...line, taxAmount: 1.23 }));
    await record({ lines: built, taxOverrides: "ON", sentLines: sent, billedLines: xeroOwn, earlierAttempts: [{ lines: built, outcome: "RAISED" }] });
    expect(written()).toMatchObject({ outcome: "COVERED", payloadHash: primaryInvoicePayloadHash(built), frozenMapping: { taxAllocation: "EARLIER_ATTEMPT" } });

    // The same reply after a lost one (#5473 review): which attempt raised the document is unknown, so the lines sent and no coverage.
    await record({ lines: built, taxOverrides: "ON", sentLines: sent, billedLines: xeroOwn, earlierAttempts: [{ lines: built, outcome: "UNKNOWN" }] });
    expect(written()).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", payloadHash: primaryInvoicePayloadHash(sent), coverage: [] });
  });

  it("warns when a slice is already covered by another manifest, and notes a manifest-key race at info", async () => {
    // adapter-pg names the index, as the realdb suite shows for the coverage key.
    const p2002 = (index: string) => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002", clientVersion: "test",
      meta: { driverAdapterError: { cause: { kind: "UniqueConstraintViolation", constraint: { index } } } },
    });
    mocks.writeExportManifest.mockRejectedValueOnce(p2002("MemberMoneyExportCoverage_documentRole_account_chargeIdenti_key"));
    await record({});
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ bookingId: BOOKING }), expect.stringContaining("already covered by another manifest"));
    expect(mocks.logInfo).not.toHaveBeenCalled();

    mocks.writeExportManifest.mockRejectedValueOnce(p2002("MemberMoneyExportManifest_documentRole_legacyKey_key"));
    await record({});
    expect(mocks.logInfo).toHaveBeenCalledWith(expect.objectContaining({ bookingId: BOOKING }), expect.stringContaining("recorded the supplementary invoice's manifest first"));
    expect(mocks.logWarn).toHaveBeenCalledTimes(1);
    expect(mocks.logError).not.toHaveBeenCalled();
  });
});

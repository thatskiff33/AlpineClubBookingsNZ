import { beforeEach, describe, expect, it, vi } from "vitest";

// The planner never queries; the recorder's wiring test drives the journal
// read, the live-coverage read and the manifest write through these mocks.
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  coverageFindFirst: vi.fn(),
  writeExportManifest: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ default: { info: mocks.logInfo, warn: mocks.logWarn, error: mocks.logError, debug: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    memberMoneyJournal: { findMany: mocks.findMany },
    $transaction: (fn: (tx: unknown) => unknown) => fn({ memberMoneyExportCoverage: { findFirst: mocks.coverageFindFirst } }),
  },
}));
vi.mock("@/lib/member-money/internal/store", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/store")),
  writeExportManifest: mocks.writeExportManifest,
}));
import { Prisma } from "@prisma/client";
import { LineAmountTypes, type LineItem } from "xero-node";
import { modificationChangeFeeKey } from "@/lib/booking-ledger-posting-keys";
import { changeFeeLineItem } from "@/lib/xero-modification-line-items";
import { BASELINE_XERO_TAX_RENDERING as BASELINE, xeroLineTax, type XeroTaxRendering } from "@/lib/xero-tax-rendering";
import { giveBackNoteScope, UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE } from "@/lib/xero-review-task-key";
import type { PostedRevenueLeg } from "@/lib/member-money/internal/components";
import { primaryInvoicePayloadHash } from "@/lib/member-money/internal/primary-invoice-plan";
import { clubTaxCode } from "@/lib/club-tax-settings";
import { splitTaxInclusiveGross } from "@/lib/member-money";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import {
  planModificationCreditNote,
  type ModificationCreditNotePlanInput,
} from "@/lib/member-money/internal/modification-credit-note-plan";
import {
  modificationCreditNoteAnchor,
  recordModificationCreditNoteManifest,
} from "@/lib/member-money/internal/modification-credit-note-manifest";

/** ALP-753 (#4525, Ledger M13): an edit's credit note's planner and recorder. */

const BOOKING = "booking-m13-note";
const MOD = "mod-note-1";
const STAY = `booking:${BOOKING}:charge`;
const FEE = modificationChangeFeeKey(MOD);
const EVENT = `modification:${MOD}`;
const CLOSE_T = "review-close:task-t:line-1";
const TAX = "GST_INCLUSIVE_1500BP";
const mapping = { code: "201", itemCode: "HUT", codeExplicitlyConfigured: true };

const leg = (account: PostedRevenueLeg["account"], chargeIdentity: string, grossCents: number, extra: Partial<PostedRevenueLeg> = {}): PostedRevenueLeg => ({
  account, chargeIdentity, side: grossCents >= 0 ? "CREDIT" : "DEBIT", amountCents: Math.abs(grossCents),
  grossCents: Math.abs(grossCents), netCents: Math.abs(grossCents), taxCents: 0,
  taxCode: TAX, bookingId: BOOKING, lodgeId: "lodge-1", ...extra,
});
/** A reduction as an edit posts it: the whole stay component corrected to zero, the remainder charged again. */
const reduction = (eventKey: string, fromCents: number, toCents: number) =>
  ({ eventKey, reversed: false, legs: [leg("BOOKING_REVENUE", STAY, -fromCents), leg("BOOKING_REVENUE", STAY, toCents)] });
const noteLine = (cents: number): LineItem => ({ description: "Night removed", quantity: 1, unitAmount: cents / 100, accountCode: "202" });

function input(overrides: Partial<ModificationCreditNotePlanInput> = {}): ModificationCreditNotePlanInput {
  return {
    bookingId: BOOKING,
    anchor: { kind: "MODIFICATION", modificationId: MOD },
    legacyKey: `booking-mod:${MOD}:mod-credit-note:4500:v1`,
    lines: [noteLine(4500)],
    taxRendering: BASELINE,
    priceLines: { source: "STORED", shareCount: 0 },
    sliceEvent: reduction(EVENT, 14000, 9500),
    // The suites before #5473 hold the builders' own lines; the journal's tax has its own below.
    taxOverrides: null,
    ...overrides,
  };
}

describe("planModificationCreditNote (ALP-753)", () => {
  it("covers the reduction the edit's event posted as a positive slice of the stay charge", () => {
    const plan = planModificationCreditNote(input());
    expect(plan).toMatchObject({
      outcome: "COVERED",
      lineTotalCents: 4500,
      coverage: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500, taxCode: TAX }],
    });
    expect(plan.payloadHash).toBe(primaryInvoicePayloadHash(input().lines));
    expect(plan.frozenMapping).toMatchObject({
      source: "BUILT", anchor: { kind: "MODIFICATION", modificationId: MOD },
      componentTaxCodes: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, taxCode: TAX }],
    });
  });

  it("covers a note sent to a separate refund account as booking revenue, whatever that account's class (#5566)", () => {
    // Hut Fee Refunds may be the income account, another revenue account or an
    // expense one (#5235). The economic slice is the same for each; only the
    // frozen line codes, and so the payload hash, record where Xero was told
    // to post it, so a replay keeps the account it was first sent to.
    const sentTo = (accountCode: string) => planModificationCreditNote(input({ lines: [{ ...noteLine(4500), accountCode }] }));
    const income = sentTo("200");
    const expense = sentTo("480");
    for (const plan of [income, expense]) {
      expect(plan).toMatchObject({
        outcome: "COVERED",
        coverage: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500, taxCode: TAX }],
      });
    }
    expect(expense.frozenMapping).toMatchObject({ lineCodes: [{ accountCode: "480" }] });
    expect(income.frozenMapping).toMatchObject({ lineCodes: [{ accountCode: "200" }] });
    expect(expense.payloadHash).not.toBe(income.payloadHash);
  });

  it("covers each itemised settled review share as its own slice", () => {
    const plan = planModificationCreditNote(input({
      lines: [noteLine(3000), noteLine(1500)],
      sliceEvent: reduction(EVENT, 14000, 11000),
      shareEvents: [reduction(CLOSE_T, 11000, 9500)],
    }));
    expect(plan).toMatchObject({
      outcome: "COVERED",
      lineTotalCents: 4500,
      coverage: [
        { sliceKey: EVENT, coveredCents: 3000 },
        { sliceKey: CLOSE_T, coveredCents: 1500 },
      ],
    });
  });

  it("covers a review task's note as its closure's slice, and reads no shares for it", () => {
    const plan = planModificationCreditNote(input({
      anchor: { kind: "REVIEW_SHARE", modificationId: MOD, taskId: "task-t" },
      lines: [noteLine(1500)],
      sliceEvent: reduction(CLOSE_T, 11000, 9500),
      shareEvents: [null],
    }));
    expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ sliceKey: CLOSE_T, coveredCents: 1500 }] });
  });

  it("refuses a note that nets the edit's change fee, by its fee line or by a fee its event moved", () => {
    const netted = planModificationCreditNote(input({
      lines: [noteLine(6500), { ...changeFeeLineItem(2000, mapping, BASELINE), unitAmount: -20 }],
      sliceEvent: { ...reduction(EVENT, 14000, 7500), legs: [...reduction(EVENT, 14000, 7500).legs, leg("FEE_REVENUE", FEE, 2000)] },
    }));
    expect(netted).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED", lineTotalCents: 4500 });
    expect(netted).not.toHaveProperty("coverage");
    // The single fallback line carries the net; the fee shows only on the event.
    const single = planModificationCreditNote(input({
      lines: [noteLine(4500)],
      sliceEvent: { ...reduction(EVENT, 14000, 7500), legs: [...reduction(EVENT, 14000, 7500).legs, leg("FEE_REVENUE", FEE, 2000)] },
    }));
    expect(single).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED" });
    // A fee line alone refuses the note, even when the event moved no fee: the stay line matches the event exactly.
    const feeLineOnly = planModificationCreditNote(input({
      lines: [noteLine(10000), { ...changeFeeLineItem(500, mapping, BASELINE), unitAmount: -5 }],
      sliceEvent: reduction(EVENT, 14000, 4000),
    }));
    expect(feeLineOnly).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED", lineTotalCents: 9500 });
    expect(feeLineOnly).not.toHaveProperty("coverage");
  });

  it("refuses an edit that raised the price: a note returns no increase", () => {
    expect(planModificationCreditNote(input({ sliceEvent: reduction(EVENT, 14000, 18500) })))
      .toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
  });

  it("refuses a share that moved the stay the other way rather than netting it", () => {
    expect(planModificationCreditNote(input({
      lines: [noteLine(4500)],
      sliceEvent: reduction(EVENT, 14000, 8000),
      shareEvents: [reduction(CLOSE_T, 8000, 9500)],
    }))).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED" });
  });

  it("refuses lines that do not carry exactly what the slices returned", () => {
    expect(planModificationCreditNote(input({ lines: [noteLine(4000)] }))).toMatchObject({ outcome: "CONFLICT", reason: "STAY_CENTS" });
  });

  it("refuses a reversed, missing or ambiguous event, and a share whose closure is any of those", () => {
    expect(planModificationCreditNote(input({ sliceEvent: { ...reduction(EVENT, 14000, 9500), reversed: true } })))
      .toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE", problem: `the journal reversed ${EVENT}` });
    expect(planModificationCreditNote(input({ sliceEvent: null })))
      .toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE", problem: "the journal holds no event for what this note returns" });
    expect(planModificationCreditNote(input({ anchor: { kind: "REVIEW_SHARE", modificationId: MOD, taskId: "task-t" }, sliceEvent: "AMBIGUOUS" })))
      .toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE" });
    for (const share of [null, "AMBIGUOUS", { ...reduction(CLOSE_T, 11000, 9500), reversed: true }] as const) {
      expect(planModificationCreditNote(input({ lines: [noteLine(3000), noteLine(1500)], sliceEvent: reduction(EVENT, 14000, 11000), shareEvents: [share] })))
        .toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE" });
    }
  });

  it("refuses a give-back or billed-offset note, naming its scope", () => {
    for (const scope of [giveBackNoteScope(undefined), UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE]) {
      const plan = planModificationCreditNote(input({ anchor: modificationCreditNoteAnchor(MOD, scope) }));
      expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "COMPONENT_UNUSABLE" });
      expect(plan.outcome === "CONFLICT" && plan.problem).toContain(scope);
    }
    expect(modificationCreditNoteAnchor(MOD, giveBackNoteScope("task-t"))).toMatchObject({ kind: "OTHER_SCOPE" });
    expect(modificationCreditNoteAnchor(MOD, "task-t")).toEqual({ kind: "REVIEW_SHARE", modificationId: MOD, taskId: "task-t" });
    expect(modificationCreditNoteAnchor(MOD, undefined)).toEqual({ kind: "MODIFICATION", modificationId: MOD });
  });

  it.each([
    ["the baseline (registered, OUTPUT2)", BASELINE],
    ["a registered period with another code", { lineAmountTypes: LineAmountTypes.Inclusive, taxType: "OUTPUT3" }],
    ["an unregistered period", { lineAmountTypes: LineAmountTypes.NoTax }],
  ] as ReadonlyArray<[string, XeroTaxRendering]>)("freezes the treatment the note was sent with under %s", (_label, taxRendering) => {
    const plan = planModificationCreditNote(input({ lines: [{ ...noteLine(4500), ...xeroLineTax(taxRendering) }], taxRendering }));
    expect(plan.outcome).toBe("COVERED");
    expect(plan.frozenMapping).toMatchObject({
      taxType: taxRendering.taxType ?? null,
      lineAmountTypes: taxRendering.lineAmountTypes,
      lineCodes: [{ accountCode: "202", itemCode: null, taxType: taxRendering.taxType ?? null }],
    });
  });
});

/**
 * #5473: the journal's GST on an edit's credit note. The stay stood at 240.00
 * (31.30 of journal tax); an edit cut it to 150.00 (19.57). The note returns
 * 90.00 carrying 11.73, where a 90.00 line's own GST at the rate is 11.74.
 */
describe("the journal's GST on an edit's credit note (#5473)", () => {
  const treatment = { registered: true as const, rateBasisPoints: 1500, taxCode: clubTaxCode(1500), xeroTaxType: "OUTPUT2" };
  const taxedLeg = (grossCents: number): PostedRevenueLeg => {
    const split = splitTaxInclusiveGross(Math.abs(grossCents), treatment)!;
    return leg("BOOKING_REVENUE", STAY, grossCents, { amountCents: split.netCents, netCents: split.netCents, taxCents: split.taxCents, taxCode: split.taxCode });
  };
  const taxedReduction = (eventKey: string, fromCents: number, toCents: number) => ({ eventKey, reversed: false, legs: [taxedLeg(-fromCents), taxedLeg(toCents)] });
  const taxedLine = (cents: number): LineItem => ({ ...noteLine(cents), taxType: "OUTPUT2" });
  const taxed = (over: Partial<ModificationCreditNotePlanInput> = {}) =>
    input({ lines: [taxedLine(9000)], sliceEvent: taxedReduction(EVENT, 24_000, 15_000), taxOverrides: "ON", ...over });
  const lineTax = (lines: LineItem[]) => lines.map((line) => providerAmountToCents(line.taxAmount));

  it("returns the slice's journal tax, positive as the note's lines are", () => {
    const plan = planModificationCreditNote(taxed());
    expect(plan.outcome).toBe("COVERED");
    expect(splitTaxInclusiveGross(9000, treatment)!.taxCents).toBe(1174); // the line's own GST at the rate
    expect(lineTax(plan.lines)).toEqual([1173]);
    expect(plan.frozenMapping.taxAllocation).toEqual({ method: "JOURNAL_LINE_SPLIT", lineTaxCents: [1173] });
    expect(plan.payloadHash).toBe(primaryInvoicePayloadHash(plan.lines));
    // 26.09 on the primary invoice, + 5.21 on the supplementary, − 11.73 here: the journal's live stay tax.
    expect(2609 + 521 - 1173).toBe(splitTaxInclusiveGross(15_000, treatment)!.taxCents);
  });

  it("taxes a review share's note from its closure", () => {
    const plan = planModificationCreditNote(taxed({
      anchor: { kind: "REVIEW_SHARE", modificationId: MOD, taskId: "task-t" },
      lines: [taxedLine(1000)],
      sliceEvent: taxedReduction(CLOSE_T, 15_000, 14_000),
    }));
    expect(lineTax(plan.lines)).toEqual([splitTaxInclusiveGross(15_000, treatment)!.taxCents - splitTaxInclusiveGross(14_000, treatment)!.taxCents]);
  });

  it("gives each line of a note that swaps nights its own GST, the one cent of journal tax on the line rounded furthest down (#5473 review)", () => {
    // 200.07 to 200.06 returned as 50.01 and −50.00: the journal moved 0.01 of GST,
    // which a share in proportion to the net would have put as 50.01 and −50.00.
    const plan = planModificationCreditNote(taxed({ lines: [taxedLine(5001), taxedLine(-5000)], sliceEvent: taxedReduction(EVENT, 20_007, 20_006) }));
    expect(plan.outcome).toBe("COVERED");
    expect(lineTax(plan.lines)).toEqual([653, -652]);
    expect(splitTaxInclusiveGross(20_007, treatment)!.taxCents - splitTaxInclusiveGross(20_006, treatment)!.taxCents).toBe(1);
  });

  /**
   * #5473 delta review: the supplementary invoice's "fee beside nights swapped at
   * one price" shape, as a note. A note never carries a fee it covers (a fee line
   * nets against the reduction: REDUCTION_NETTED, below), so the shape here is
   * the swap beside what the note does return: the swapped lines take their own
   * GST and net to nothing, and the journal's tax is the returned night's.
   */
  describe("a note whose edit swaps nights at one price", () => {
    const swapLines = [taxedLine(5000), taxedLine(-5000), taxedLine(2000)];

    it("gives every line its own GST when the edit also returns a night: 6.52, −6.52 and 2.61", () => {
      // 200.00 to 180.00: the journal returned 26.09 − 23.48 = 2.61 of GST.
      const plan = planModificationCreditNote(taxed({ lines: swapLines, sliceEvent: taxedReduction(EVENT, 20_000, 18_000) }));
      expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ sliceKey: EVENT, coveredCents: 2000 }] });
      expect(lineTax(plan.lines)).toEqual([652, -652, 261]);
      expect(plan.frozenMapping.taxAllocation).toEqual({ method: "JOURNAL_LINE_SPLIT", lineTaxCents: [652, -652, 261] });
    });

    it("gives every line its own GST when the edit's own event moved nothing and a settled review share returned the night", () => {
      // The edit's event covers no slice (it moved the stay by nothing); the share's closure covers the 20.00.
      const plan = planModificationCreditNote(taxed({
        lines: swapLines,
        sliceEvent: taxedReduction(EVENT, 20_000, 20_000),
        shareEvents: [taxedReduction(CLOSE_T, 20_000, 18_000)],
      }));
      expect(plan).toMatchObject({ outcome: "COVERED", coverage: [{ sliceKey: CLOSE_T, coveredCents: 2000 }] });
      expect(lineTax(plan.lines)).toEqual([652, -652, 261]);
    });

    it("stays the stated conflict, with the builders' lines, when the swap sits beside a fee", () => {
      const lines = [taxedLine(5000), taxedLine(-5000), changeFeeLineItem(-2000, mapping, BASELINE)];
      const plan = planModificationCreditNote(taxed({ lines, sliceEvent: { ...taxedReduction(EVENT, 20_000, 20_000) } }));
      expect(plan).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED" });
      expect(plan.lines).toEqual(lines);
    });
  });

  it("keeps Xero's own tax on a give-back note, a netted note, while paused and when unregistered", () => {
    const giveBack = planModificationCreditNote(taxed({ anchor: { kind: "OTHER_SCOPE", modificationId: MOD, scope: giveBackNoteScope("task-t") } }));
    expect(giveBack.lines).toEqual(taxed().lines);
    const netted = planModificationCreditNote(taxed({ lines: [taxedLine(9000), changeFeeLineItem(-2000, mapping, BASELINE)] }));
    expect(netted).toMatchObject({ outcome: "CONFLICT", reason: "REDUCTION_NETTED" });
    expect(netted.lines.every((line) => line.taxAmount === undefined)).toBe(true);
    const paused = planModificationCreditNote(taxed({ taxOverrides: "PAUSED" }));
    expect(paused).toMatchObject({ outcome: "COVERED", lines: taxed().lines, frozenMapping: { taxAllocation: "PAUSED" } });
    const unregistered = planModificationCreditNote(taxed({ taxRendering: { lineAmountTypes: LineAmountTypes.NoTax }, lines: [noteLine(9000)] }));
    expect(unregistered).toMatchObject({ outcome: "COVERED", lines: [noteLine(9000)] });
    expect(unregistered.frozenMapping).not.toHaveProperty("taxAllocation");
  });
});

describe("recordModificationCreditNoteManifest (ALP-753)", () => {
  const journals = [
    // At 15%: 140.00 carries 18.26 of GST and 95.00 12.39, so the 45.00 note returns 5.87.
    { event: { eventKey: EVENT }, reversedBy: null, lines: [
      leg("BOOKING_REVENUE", STAY, -14000, { netCents: 12174, taxCents: 1826 }), leg("BOOKING_REVENUE", STAY, 9500, { netCents: 8261, taxCents: 1239 }),
    ] },
  ];
  const record = (overrides: Partial<Parameters<typeof recordModificationCreditNoteManifest>[0]> = {}) => {
    // Sent as built and returned as sent, unless a case says otherwise.
    const lines = overrides.lines ?? [noteLine(4500)];
    return recordModificationCreditNoteManifest({
      bookingId: BOOKING,
      modificationId: MOD,
      legacyKey: `booking-mod:${MOD}:mod-credit-note:4500:v1`,
      lines,
      taxRendering: BASELINE,
      priceLines: { source: "STORED", shareCount: 0 },
      itemisedShareTaskIds: [],
      providerCreditNoteId: "credit-1",
      taxOverrides: null,
      sentLines: lines,
      billedLines: lines,
      earlierAttempts: [],
      ...overrides,
    });
  };
  const written = () => mocks.writeExportManifest.mock.calls.at(-1)?.[1];
  const p2002 = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.findMany.mockImplementation(async ({ where }: { where: { event: { eventKey: string | { startsWith: string } } } }) => {
      const key = where.event.eventKey;
      return journals.filter(({ event }) => (typeof key === "string" ? event.eventKey === key : event.eventKey.startsWith(key.startsWith)));
    });
    mocks.coverageFindFirst.mockResolvedValue(null);
    mocks.writeExportManifest.mockResolvedValue("WRITTEN");
  });

  it("writes the covered slice under the note's own role and key", async () => {
    await record();
    expect(written()).toMatchObject({
      documentRole: "MODIFICATION_CREDIT_NOTE",
      legacyKey: `booking-mod:${MOD}:mod-credit-note:4500:v1`,
      bookingId: BOOKING,
      outcome: "COVERED",
      reason: null,
      providerInvoiceId: "credit-1",
      lineTotalCents: 4500,
      coverage: [{ account: "BOOKING_REVENUE", chargeIdentity: STAY, sliceKey: EVENT, coveredCents: 4500 }],
    });
    // Only live cover under another key counts as taken: a replay of this key is the store's SAME.
    expect(mocks.coverageFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        documentRole: "MODIFICATION_CREDIT_NOTE",
        manifest: { release: { is: null }, NOT: { legacyKey: `booking-mod:${MOD}:mod-credit-note:4500:v1` } },
      }),
    }));
  });

  it("records the journal's tax the note was sent with, and a Xero change to it as TAX_CENTS with no coverage (#5473)", async () => {
    const sent = [{ ...noteLine(4500), taxAmount: 5.87 }];
    await record({ taxOverrides: "ON", sentLines: sent, billedLines: sent });
    expect(written()).toMatchObject({ outcome: "COVERED", payloadHash: primaryInvoicePayloadHash(sent), frozenMapping: { taxAllocation: { lineTaxCents: [587] } } });

    await record({ taxOverrides: "ON", sentLines: sent, billedLines: [{ ...noteLine(4500), taxAmount: 5.88 }] });
    expect(written()).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", coverage: [] });
    // The conflict covers nothing, so it is never retried for a slice race.
    expect(mocks.coverageFindFirst).toHaveBeenCalledTimes(1);
  });

  it("records a second note on a slice another note still covers as ALREADY_COVERED, with no coverage", async () => {
    mocks.coverageFindFirst.mockResolvedValue({ sliceKey: EVENT, manifest: { providerInvoiceId: "credit-1" } });
    await record({ legacyKey: `booking-mod:${MOD}:mod-credit-note:4500:v2`, providerCreditNoteId: "credit-2" });
    expect(written()).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED", coverage: [], providerInvoiceId: "credit-2" });
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: "ALREADY_COVERED" }), expect.stringContaining("Another edit credit note already returns this slice"));
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("does not match the journal"));
  });

  it("retries a covered note that lost the race for its slice once, so it records ALREADY_COVERED against the winner", async () => {
    mocks.writeExportManifest.mockRejectedValueOnce(p2002());
    mocks.coverageFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ sliceKey: EVENT, manifest: { providerInvoiceId: "credit-1" } });
    await expect(record({ providerCreditNoteId: "credit-2" })).resolves.toBeUndefined();
    expect(mocks.writeExportManifest).toHaveBeenCalledTimes(2);
    expect(written()).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED", coverage: [], providerInvoiceId: "credit-2" });
  });

  it("does not retry a unique-key failure on a note the planner already refused", async () => {
    mocks.writeExportManifest.mockRejectedValueOnce(p2002());
    // 99.99 returned against a 45.00 reduction: a CONFLICT before any precheck.
    await expect(record({ lines: [noteLine(9999)] })).resolves.toBeUndefined();
    expect(mocks.writeExportManifest).toHaveBeenCalledTimes(1);
    expect(mocks.logInfo).toHaveBeenCalledWith(expect.objectContaining({ bookingId: BOOKING }), expect.stringContaining("first row stands"));
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("no manifest row was recorded"));
  });

  it("never throws: a unique-key race lost twice is warned of as leaving no manifest, any other failure logged", async () => {
    mocks.writeExportManifest.mockRejectedValueOnce(p2002()).mockRejectedValueOnce(p2002());
    await expect(record()).resolves.toBeUndefined();
    expect(mocks.writeExportManifest).toHaveBeenCalledTimes(2);
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ role: "MODIFICATION_CREDIT_NOTE", bookingId: BOOKING, legacyKey: expect.any(String) }),
      expect.stringContaining("no manifest row was recorded"),
    );
    // No first row of this note stands, so the harmless-duplicate line must not contradict the warning.
    expect(mocks.logInfo).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("first row stands"));
    mocks.findMany.mockRejectedValueOnce(new Error("database gone"));
    await expect(record()).resolves.toBeUndefined();
    expect(mocks.logError).toHaveBeenCalledWith(expect.objectContaining({ bookingId: BOOKING }), expect.stringContaining("the note is unchanged"));
  });
});

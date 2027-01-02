/**
 * The integer-only GST split (#4626, Ledger M3a; D3). At the rates a club
 * uses, a floating-point split happens to agree with this one for every
 * representable cent value, so no value sweep can tell them apart: the source
 * guard at the end is what holds `INV-MONEY-003` here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clubTaxCode, clubTaxRateOfCode, type ClubTaxTreatment } from "@/lib/club-tax-settings";
import { allocateTaxAcrossLines, splitTaxInclusiveGross } from "@/lib/member-money";
import { allocateTaxByLineSplit, splitUnderPostedCode, taxLinesFromJournal } from "@/lib/member-money/internal/tax";
import { MAX_INTEGER_CENTS as MAX_MEMBER_MONEY_CENTS } from "@/lib/money-input";
import { stripComments } from "./support/strip-comments";

const registered = (rateBasisPoints: number): ClubTaxTreatment => ({ registered: true, rateBasisPoints, taxCode: clubTaxCode(rateBasisPoints), xeroTaxType: "OUTPUT2" });

/** Deterministic large values across the column's range (no Math.random in tests). */
function* spread(count: number): Generator<number> {
  let state = 4626n;
  for (let index = 0; index < count; index++) {
    state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    yield Number(state % BigInt(MAX_MEMBER_MONEY_CENTS + 1));
  }
}

describe("splitTaxInclusiveGross", () => {
  it("splits today's 15% inclusive charges as the invoices show them", () => {
    expect(splitTaxInclusiveGross(11500, registered(1500))).toEqual({ grossCents: 11500, netCents: 10000, taxCents: 1500, taxCode: "GST_INCLUSIVE_1500BP" });
    expect(splitTaxInclusiveGross(100, registered(1500))).toMatchObject({ netCents: 87, taxCents: 13 });
    expect(splitTaxInclusiveGross(1, registered(1500))).toMatchObject({ netCents: 1, taxCents: 0 });
    expect(splitTaxInclusiveGross(0, registered(1500))).toMatchObject({ netCents: 0, taxCents: 0 });
  });

  it("rounds an exact half up", () => {
    // 1 cent at 100%: the tax is exactly half a cent.
    expect(splitTaxInclusiveGross(1, registered(10_000))).toMatchObject({ taxCents: 1, netCents: 0 });
    expect(splitTaxInclusiveGross(3, registered(10_000))).toMatchObject({ taxCents: 2, netCents: 1 });
  });

  it.each([0, 1, 900, 1250, 1500, 2000, 9999, 10_000])("keeps integer gross = net + tax, correctly rounded, at %i basis points", (rate) => {
    const values = [...Array.from({ length: 30_001 }, (_, cents) => cents), ...spread(2_000), MAX_MEMBER_MONEY_CENTS];
    for (const grossCents of values) {
      const split = splitTaxInclusiveGross(grossCents, registered(rate))!;
      expect(Number.isSafeInteger(split.netCents) && Number.isSafeInteger(split.taxCents)).toBe(true);
      expect(split.netCents + split.taxCents).toBe(grossCents);
      expect(split.netCents).toBeGreaterThanOrEqual(0);
      // tax is the nearest integer to gross × rate / (10000 + rate), halves up:
      // |2·tax·d − 2·gross·rate| ≤ d, with equality only when rounding up.
      const d = 10_000n + BigInt(rate);
      const error = 2n * BigInt(split.taxCents) * d - 2n * BigInt(grossCents) * BigInt(rate);
      expect(error <= d && error > -d, `${grossCents} at ${rate}`).toBe(true);
    }
  });

  it("records no split for a club that is not GST-registered", () => {
    for (const grossCents of [0, 1, 11500, MAX_MEMBER_MONEY_CENTS]) {
      expect(splitTaxInclusiveGross(grossCents, { registered: false })).toBeNull();
    }
  });

  it.each([-1, 0.5, Number.NaN, MAX_MEMBER_MONEY_CENTS + 1])("refuses %s as a gross amount", (grossCents) => {
    expect(() => splitTaxInclusiveGross(grossCents, registered(1500))).toThrow(/integer cents/);
  });

  it("computes in integers only: BigInt arithmetic, no Math, decimals or float parsing (INV-MONEY-003)", () => {
    const sources = ["src/lib/member-money/internal/tax.ts", "src/lib/money-largest-remainder.ts"].map((file) => stripComments(readFileSync(file, "utf8")));
    for (const each of sources) expect(each).toMatch(/BigInt\(/);
    const source = sources.join("\n");
    expect(source).not.toMatch(/\bMath\.|parseFloat|toFixed|Number\.parseFloat/);
    expect(source).not.toMatch(/\b\d+\.\d+\b/);
    // Every division is between BigInt operands: its divisor is a parenthesised product ending in a bigint literal or variable.
    for (const division of source.matchAll(/\)\s*\/\s*([^/\n;]+)/g)) expect(division[1]).toMatch(/^\(2n \* divisor\)/);
    // #5208: the allocator divides a BigInt product by the BigInt sum of its weights, and nothing else.
    const allocatorDivisions = [...source.matchAll(/\b(\w+)\s*[/%]\s*(\w+)\b/g)];
    expect(allocatorDivisions).not.toHaveLength(0);
    for (const division of allocatorDivisions) expect([division[1], division[2]]).toEqual(["scaled", "sum"]);
  });
});

describe("taxLinesFromJournal (#5473)", () => {
  const lines = [{ description: "a" }, { description: "b" }, { description: "fee" }, { description: "c" }];

  it("shares each group's tax across its own lines only, in dollars", () => {
    const taxed = taxLinesFromJournal(lines, [8000, 8000, 2500, 4000], [
      { indexes: [0, 1, 3], taxCents: 2609, label: "stay" },
      { indexes: [2], taxCents: 326, label: "fee" },
    ]);
    expect(taxed).toEqual({
      lineTaxCents: [1044, 1043, 326, 522],
      lines: [{ description: "a", taxAmount: 10.44 }, { description: "b", taxAmount: 10.43 }, { description: "fee", taxAmount: 3.26 }, { description: "c", taxAmount: 5.22 }],
    });
  });

  it("takes each line's own GST first in a group that names the journal's rate", () => {
    // +51.00 and −50.00 sharing 0.14: in proportion 7.14 and −7.00; by each line's own split 6.66 and −6.52.
    expect(taxLinesFromJournal(lines.slice(0, 2), [5100, -5000], [{ indexes: [0, 1], taxCents: 14, label: "stay" }]))
      .toMatchObject({ lineTaxCents: [714, -700] });
    expect(taxLinesFromJournal(lines.slice(0, 2), [5100, -5000], [{ indexes: [0, 1], taxCents: 14, rateBasisPoints: 1500, label: "stay" }]))
      .toMatchObject({ lineTaxCents: [666, -652] });
  });

  it("names the group whose tax cannot be shared", () => {
    expect(taxLinesFromJournal(lines.slice(0, 1), [100], [{ indexes: [0], taxCents: 101, label: "the stay's tax cannot be shared" }]))
      .toEqual({ problem: "the stay's tax cannot be shared: the component's tax is more than its lines' gross" });
  });

  it.each([
    ["a line in no group", [{ indexes: [0], taxCents: 0, label: "x" }]],
    ["a line in two groups", [{ indexes: [0, 1], taxCents: 0, label: "x" }, { indexes: [1], taxCents: 0, label: "y" }]],
    ["a position past the lines", [{ indexes: [0, 1, 2], taxCents: 0, label: "x" }]],
  ])("refuses %s", (_name, groups) => {
    expect(taxLinesFromJournal(lines.slice(0, 2), [100, 100], groups)).toHaveProperty("problem");
  });
});

describe("allocateTaxAcrossLines (#5208, Option A)", () => {
  const shares = (tax: number, lines: number[]) => {
    const allocation = allocateTaxAcrossLines(tax, lines);
    if ("problem" in allocation) throw new Error(allocation.problem);
    return allocation.lineTaxCents;
  };

  it("shares the decision's worked example as the owner was shown it", () => {
    // 20000c at 15%: the journal's tax is 2609c; Xero's own per-line sum is 1043 + 1043 + 522 = 2608c.
    expect(splitTaxInclusiveGross(20_000, registered(1500))!.taxCents).toBe(2609);
    expect(shares(2609, [8000, 8000, 4000])).toEqual([1044, 1043, 522]);
  });

  it("gives tied remainders to the earliest lines", () => {
    const tax = splitTaxInclusiveGross(48_000, registered(1500))!.taxCents;
    expect(tax).toBe(6261);
    expect(shares(tax, [8000, 8000, 8000, 8000, 8000, 8000])).toEqual([1044, 1044, 1044, 1043, 1043, 1043]);
  });

  it("takes signed tax off a promo line, and none on a zero line", () => {
    const lines = [8000, 8000, 0, -2000];
    const tax = splitTaxInclusiveGross(14_000, registered(1500))!.taxCents;
    const result = shares(tax, lines);
    expect(result.reduce((a, b) => a + b, 0)).toBe(tax);
    expect(result[2]).toBe(0);
    expect(result[3]).toBeLessThan(0);
  });

  it.each([1500, 1250, 900])("sums to the component's tax, each line within a cent of its exact share, at %i basis points", (rate) => {
    const values = [...spread(400)].map((v) => v % 500_000);
    for (let start = 0; start + 5 <= values.length; start += 5) {
      const lines = values.slice(start, start + 5).map((v, i) => (i === 4 ? -(v % 3000) : v));
      const gross = lines.reduce((a, b) => a + b, 0);
      if (gross <= 0) continue;
      const tax = splitTaxInclusiveGross(gross, registered(rate))!.taxCents;
      const result = shares(tax, lines);
      expect(result.reduce((a, b) => a + b, 0)).toBe(tax);
      lines.forEach((line, i) => {
        // |share − tax × line / gross| < 1, held in integers: |share·gross − tax·line| < gross.
        const error = BigInt(result[i]!) * BigInt(gross) - BigInt(tax) * BigInt(line);
        expect(error < BigInt(gross) && error > -BigInt(gross)).toBe(true);
      });
    }
  });

  it("shares nothing when there is nothing to share", () => {
    expect(shares(0, [0, 0])).toEqual([0, 0]);
    expect(shares(0, [])).toEqual([]);
    expect(shares(0, [500, -500])).toEqual([0, 0]);
  });

  it.each([
    [-1, [100]],
    [101, [100]],
    [1, [0]],
    [1, [100, -200]],
    [0.5, [100]],
    [1, [Number.NaN]],
  ])("refuses tax %s across %j", (tax, lines) => {
    expect(allocateTaxAcrossLines(tax, lines)).toHaveProperty("problem");
  });
});

describe("allocateTaxByLineSplit (#5473 review)", () => {
  const own = (cents: number) => (cents < 0 ? -1 : 1) * splitTaxInclusiveGross(Math.abs(cents), registered(1500))!.taxCents;

  it.each([
    { tax: 14, lines: [5100, -5000], expected: [666, -652] },
    { tax: 66, lines: [10_500, -10_000], expected: [1370, -1304] },
    { tax: 1, lines: [5001, -5000], expected: [653, -652] },
    // The primary invoice's worked example comes out the same either way.
    { tax: 2609, lines: [8000, 8000, 4000], expected: [1044, 1043, 522] },
    // A cent down goes to the line whose split rounded furthest up, the earliest on a tie.
    { tax: 1172, lines: [4500, 4500], expected: [586, 586] },
    { tax: 1173, lines: [4500, 4500], expected: [586, 587] },
  ])("shares $tax across $lines as $expected, each within a cent of its own split", ({ tax, lines, expected }) => {
    expect(allocateTaxByLineSplit(tax, lines, 1500)).toEqual({ lineTaxCents: expected });
    for (const [index, cents] of lines.entries()) expect(Math.abs(expected[index]! - own(cents))).toBeLessThanOrEqual(1);
  });

  it.each([
    // The 3-cent line's own GST is nothing, so the spare cent goes to the other line, whichever way it runs.
    { tax: 653, lines: [5000, 3], expected: [653, 0] },
    { tax: 651, lines: [5000, -3], expected: [651, 0] },
    { tax: -651, lines: [-5000, 3], expected: [-651, 0] },
    // A cent off a 1-cent split reaches nothing and stops there.
    { tax: 0, lines: [10], expected: [0] },
    { tax: 0, lines: [-10], expected: [0] },
  ])("never puts GST on a line with none of its own: $tax across $lines is $expected", ({ tax, lines, expected }) => {
    const shared = allocateTaxByLineSplit(tax, lines, 1500);
    expect(shared).toEqual({ lineTaxCents: expected });
    // No line's GST runs against its own amount, and none is -0.
    for (const [index, cents] of ("lineTaxCents" in shared ? shared.lineTaxCents : []).entries()) {
      expect(cents * lines[index]!).toBeGreaterThanOrEqual(0);
      expect(Object.is(cents, -0)).toBe(false);
    }
  });

  it.each([
    [17, [5100, -5000]], // four cents of residual over two lines
    // +10 and -3 hold 1 cent and no GST: two more cents would put one on the line with none (2 and +1 before the review).
    [3, [10, -3]],
    // A 1-cent split cannot go a cent past nothing, to GST against the line's own amount.
    [-1, [10]],
    [1, [3]],
    [1, []],
    [Number.NaN, [100]],
    [1, [MAX_MEMBER_MONEY_CENTS + 1]],
  ])("refuses tax %s across %j", (tax, lines) => {
    expect(allocateTaxByLineSplit(tax, lines, 1500)).toHaveProperty("problem");
  });
});

describe("splitUnderPostedCode (#4519)", () => {
  it("splits what is left under the code it was posted with; posted untaxed, it stays untaxed", () => {
    expect(splitUnderPostedCode(11_500, "GST_INCLUSIVE_1500BP")).toEqual({ grossCents: 11_500, netCents: 10_000, taxCents: 1_500, taxCode: "GST_INCLUSIVE_1500BP" });
    expect(splitUnderPostedCode(11_500, null)).toBe("untaxed");
    expect(() => splitUnderPostedCode(11_500, "OTHER")).toThrow(/names no rate/);
  });
});

describe("clubTaxRateOfCode", () => {
  it("reads back the rate every code was minted with, and nothing else", () => {
    for (const rate of [0, 1250, 1500, 10_000]) expect(clubTaxRateOfCode(clubTaxCode(rate))).toBe(rate);
    for (const code of ["GST_INCLUSIVE_01500BP", "GST_INCLUSIVE_10001BP", "GST_INCLUSIVE_BP", "OUTPUT2", " GST_INCLUSIVE_1500BP"]) {
      expect(clubTaxRateOfCode(code)).toBeNull();
    }
  });
});

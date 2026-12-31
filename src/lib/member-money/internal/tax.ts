import { clubTaxRateOfCode, type ClubTaxTreatment } from "../../club-tax-settings";
import { MAX_INTEGER_CENTS } from "../../money-input";

/** A charge's frozen split: integer cents, gross = net + tax, and the code it was taxed under. */
export interface MemberMoneyTaxSplit {
  grossCents: number;
  netCents: number;
  taxCents: number;
  taxCode: string;
}

/**
 * The tax inside a GST-inclusive gross amount, in integer cents only
 * (`INV-MONEY-001`, `INV-MONEY-003`): tax = round-half-up(gross × rate /
 * (10000 + rate)), net = gross − tax. BigInt keeps every step exact, so no
 * product is ever rounded through a double. An unregistered club has no split:
 * `null`, so the leg records no tax fields and the batch no GST leg.
 */
export function splitTaxInclusiveGross(grossCents: number, treatment: ClubTaxTreatment): MemberMoneyTaxSplit | null {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 || grossCents > MAX_INTEGER_CENTS) {
    throw new Error(`A gross amount must be integer cents from 0 to ${MAX_INTEGER_CENTS}; got ${grossCents}.`);
  }
  if (!treatment.registered) return null;
  const rate = BigInt(treatment.rateBasisPoints);
  const divisor = 10_000n + rate;
  // round-half-up(a / b) for a, b >= 0 is floor((2a + b) / 2b).
  const taxCents = Number((2n * BigInt(grossCents) * rate + divisor) / (2n * divisor));
  return { grossCents, netCents: grossCents - taxCents, taxCents, taxCode: treatment.taxCode };
}

/**
 * What is left of a posted component, split again under the code it was posted
 * with, never today's (`INV-MONEY-041`): the remainder a partial reduction
 * charges back. `null` (posted untaxed) stays untaxed.
 */
export function splitUnderPostedCode(grossCents: number, taxCode: string | null): MemberMoneyTaxSplit | "untaxed" {
  if (taxCode === null) return "untaxed";
  const rateBasisPoints = clubTaxRateOfCode(taxCode);
  if (rateBasisPoints === null) throw new Error(`The posted tax code ${taxCode} names no rate.`);
  return splitTaxInclusiveGross(grossCents, { registered: true, rateBasisPoints, taxCode, xeroTaxType: "" })!;
}

/**
 * Share integer cents over integer weights, in weight order: each exact share is
 * total × weight / weights' sum, signed, floored, and the cents left over go one
 * each to the largest remainders, the earliest first on a tie. The shares sum to
 * the total exactly. Weights that sum to zero share nothing. BigInt throughout
 * (`INV-MONEY-003`). For a total from 0 to the weights' sum, over weights that
 * are not negative, no share exceeds its weight: a leftover cent only goes to a
 * share that was rounded down.
 */
export function allocateByLargestRemainder(totalCents: number, weights: readonly number[]): number[] {
  if (![totalCents, ...weights].every(Number.isSafeInteger)) throw new Error("A shared total and its weights must be integers.");
  const total = BigInt(totalCents);
  const sum = weights.reduce((running, weight) => running + BigInt(weight), 0n);
  if (sum === 0n) return weights.map(() => 0);
  if (sum < 0n) throw new Error("Weights must not sum to less than zero.");
  const shares = weights.map((weight, index) => {
    const scaled = total * BigInt(weight);
    // Floor division for a signed numerator over a positive sum.
    let floor = scaled / sum;
    if (scaled % sum < 0n) floor -= 1n;
    return { index, floor, remainder: scaled - floor * sum };
  });
  let left = total - shares.reduce((running, share) => running + share.floor, 0n);
  const byRemainder = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const share of byRemainder) {
    if (left === 0n) break;
    share.floor += 1n;
    left -= 1n;
  }
  return shares.map((share) => Number(share.floor));
}

/** Each line's share of a component's tax, in line order, or why there is none. */
export type MemberMoneyLineTaxAllocation = { lineTaxCents: number[] } | { problem: string };

/**
 * Share one component's journal tax across the invoice lines that bill it
 * (#5208, owner decision 18 Nov 2026, Option A: the journal's GST is the figure
 * of record). Each line's exact share is tax × line gross / component gross,
 * signed, so a promo line takes negative tax, and the shares sum to the
 * component's tax exactly, each within a cent of its exact share
 * (`allocateByLargestRemainder`).
 *
 * A problem, never a throw, when the inputs cannot be shared: tax below zero or
 * above the lines' gross, or a value that is not integer cents.
 */
export function allocateTaxAcrossLines(componentTaxCents: number, lineGrossCents: readonly number[]): MemberMoneyLineTaxAllocation {
  if (!Number.isSafeInteger(componentTaxCents) || !lineGrossCents.every(Number.isSafeInteger)) {
    return { problem: "a tax or line amount is not integer cents" };
  }
  const tax = BigInt(componentTaxCents);
  const gross = lineGrossCents.reduce((sum, cents) => sum + BigInt(cents), 0n);
  if (tax < 0n) return { problem: "the component's tax is below zero" };
  if (tax > gross) return { problem: "the component's tax is more than its lines' gross" };
  return { lineTaxCents: allocateByLargestRemainder(componentTaxCents, lineGrossCents) };
}

/**
 * Share a journal tax figure across lines that each take their own GST first
 * (#5473 review): every line's own tax-inclusive split at the rate the journal
 * charged (`splitTaxInclusiveGross`, signed, so a removed night takes negative
 * tax), then only the residual, the figure less the sum of those splits, one
 * cent at a time to the lines whose own split rounded furthest the other way,
 * the earliest line first on a tie. So the shares sum to the figure exactly and
 * every line is within a cent of its own split.
 *
 * Why not the proportional share (`allocateTaxAcrossLines`): a slice document
 * nets added and removed nights, so its lines can be large against a small
 * net, and a proportional share multiplies the figure's rounding by line over
 * net (+51.00 and −50.00 sharing 14 cents put 7.14 of GST on the 51.00 line).
 *
 * Only a line whose own split is not 0 can take a cent, so a line with no GST
 * of its own never gains any and no line's GST crosses zero: one cent from a
 * split of at least a cent either way reaches 0 at most.
 *
 * A problem, never a throw, when the residual is more than a cent for each
 * line that can take one (some line would move further than a cent from its
 * own split, or a 0 split would have to move), or a value is not integer
 * cents. BigInt throughout (`INV-MONEY-003`).
 */
export function allocateTaxByLineSplit(taxCents: number, lineGrossCents: readonly number[], rateBasisPoints: number): MemberMoneyLineTaxAllocation {
  if (!Number.isSafeInteger(taxCents) || !lineGrossCents.every((cents) => Number.isSafeInteger(cents) && cents <= MAX_INTEGER_CENTS && -cents <= MAX_INTEGER_CENTS)) {
    return { problem: "a tax or line amount is not integer cents" };
  }
  const treatment: ClubTaxTreatment = { registered: true, rateBasisPoints, taxCode: "", xeroTaxType: "" };
  // `0 - tax`, so a removed line with no GST of its own is 0 and never -0.
  const ownSplit = (gross: number) => (gross < 0 ? 0 - splitTaxInclusiveGross(-gross, treatment)!.taxCents : splitTaxInclusiveGross(gross, treatment)!.taxCents);
  const shares = lineGrossCents.map((gross, index) => {
    const own = ownSplit(gross);
    // How far the exact tax lies above the rounded split, scaled by (10000 + rate) to stay whole.
    const above = BigInt(gross) * BigInt(rateBasisPoints) - BigInt(own) * (10_000n + BigInt(rateBasisPoints));
    return { index, cents: own, above };
  });
  let residual = taxCents - shares.reduce((sum, share) => sum + share.cents, 0);
  // A line whose own GST is nothing takes none, and no line's GST changes sign: a cent off a 1-cent split reaches 0, never past it.
  const movable = shares.filter((share) => share.cents !== 0);
  if (residual > movable.length || -residual > movable.length) return { problem: "the journal's tax is more than a cent a line from the lines' own GST" };
  const step = residual > 0 ? 1 : -1;
  // A cent up goes where the exact tax lies furthest above the split; a cent down, furthest below.
  const order = movable.sort((a, b) => (a.above === b.above ? a.index - b.index : (a.above > b.above ? -step : step)));
  for (const share of order) {
    if (residual === 0) break;
    share.cents += step;
    residual -= step;
  }
  return { lineTaxCents: shares.map((share) => share.cents) };
}

/** The lines that bill one journal component (or one slice of it), and the journal tax they share. */
export interface JournalTaxGroup {
  /** Positions in the document's lines; every line belongs to exactly one group. */
  indexes: readonly number[];
  taxCents: number;
  /** What the group is, for a problem's words: "the stay's tax cannot be shared across its lines". */
  label: string;
  /**
   * The rate the journal charged the group at (`clubTaxRateOfCode`): set, each
   * line takes its own split and only the residual is shared
   * (`allocateTaxByLineSplit`). The slice documents set it, because their lines
   * net added and removed nights. Absent, the tax is shared in proportion
   * (`allocateTaxAcrossLines`): the primary invoice's allocation, frozen by #5208
   * and unchanged.
   */
  rateBasisPoints?: number;
}

/**
 * A document's lines with the journal's tax on each (#5208, #5473): each group's
 * tax shared across its lines, in proportion (`allocateTaxAcrossLines`) or by
 * each line's own split (`allocateTaxByLineSplit`) as the group says, and set
 * as the line's `taxAmount` in dollars, as Xero takes it. The primary invoice,
 * the supplementary invoice and an edit's credit note all render their tax
 * through here. Pure. A problem, never a throw, when a group cannot be
 * shared or the groups do not cover every line exactly once.
 */
export function taxLinesFromJournal<Line extends object>(
  lines: readonly Line[],
  lineGrossCents: readonly number[],
  groups: readonly JournalTaxGroup[],
): { lines: Array<Line & { taxAmount: number }>; lineTaxCents: number[] } | { problem: string } {
  if (lineGrossCents.length !== lines.length) return { problem: "every line needs its gross" };
  const lineTaxCents: Array<number | undefined> = lines.map(() => undefined);
  for (const group of groups) {
    const gross = group.indexes.map((index) => lineGrossCents[index] ?? Number.NaN);
    const shared = group.rateBasisPoints === undefined
      ? allocateTaxAcrossLines(group.taxCents, gross)
      : allocateTaxByLineSplit(group.taxCents, gross, group.rateBasisPoints);
    if ("problem" in shared) return { problem: `${group.label}: ${shared.problem}` };
    for (const [position, index] of group.indexes.entries()) {
      if (lineTaxCents[index] !== undefined || index < 0 || index >= lines.length) return { problem: "a line is in no group or in more than one" };
      lineTaxCents[index] = shared.lineTaxCents[position]!;
    }
  }
  if (lineTaxCents.some((cents) => cents === undefined)) return { problem: "a line is in no group or in more than one" };
  const cents = lineTaxCents as number[];
  return { lines: lines.map((line, index) => ({ ...line, taxAmount: cents[index]! / 100 })), lineTaxCents: cents }; // Xero takes whole units, not cents
}

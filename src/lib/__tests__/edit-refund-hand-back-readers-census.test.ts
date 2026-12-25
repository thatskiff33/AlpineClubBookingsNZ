/**
 * #3827 (`INV-PAY-117`): an edit's refund hand-back, and (D-3813-7) an
 * approved refund request's, is a `CANCELLED_BOOKING_HAND_BACK` marked by its
 * occurrence key, so a reader that selects a CANCELLATION's hand-backs by kind
 * alone would count one (the repair tool's late-cash evidence, the organisation hand-back's
 * duplicate check). Every production read that filters on that kind must also
 * spread `NOT_NON_CANCELLATION_HAND_BACK_WHERE`, the one spelling of the exclusion,
 * or use `CANCELLATION_HAND_BACK_WHERE`, which holds the kind and the exclusion
 * together (ALP-1111). Using it excuses nothing: a read that also names the kind
 * itself must still spread the exclusion.
 *
 * A reader OF the edit hand-backs (`openNonCancellationHandBackCents`) spreads the
 * positive `NON_CANCELLATION_HAND_BACK_WHERE` instead, so it names no kind here.
 *
 * Reads the source from disk: no import edge reaches these files.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { CANCELLATION_HAND_BACK_WHERE, NOT_NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";

import { balancedBrackets } from "./support/balanced-brackets";
import { blankLiterals } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = path.resolve(__dirname, "../../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === "__tests__" || name === "node_modules") return [];
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

/**
 * The text of every read of the tasks: each `manualRefundTask.findFirst/findMany/
 * count/aggregate/groupBy(...)` call, and (#3829) each NESTED relation read
 * `manualRefundTasks: { ... }` inside another model's select or include - the
 * shape the ledger census and the cancel preview load tasks through, which a
 * call-only scan never reached.
 */
function readCalls(source: string): string[] {
  const calls: string[] = [];
  const shapes = [
    /manualRefundTask\.(?:findFirst|findMany|count|aggregate|groupBy)\(/g,
    /manualRefundTasks:\s*\{/g,
  ];
  if (!source.includes("manualRefundTask")) return calls;
  // Found over masked text: a read named in a comment or string is not one.
  const structure = blankLiterals(source);
  for (const re of shapes) {
    for (let match = re.exec(structure); match; match = re.exec(structure)) {
      const { end } = balancedBrackets(source, match.index + match[0].length - 1, structure);
      calls.push(source.slice(match.index, end + 1));
    }
  }
  return calls;
}

const EXCLUSION = "...NOT_NON_CANCELLATION_HAND_BACK_WHERE";
/** The shared filter by its own name: `\b` leaves out the `NOT_NON_` and `NON_` constants that end the same way. */
const SHARED_FILTER = /\bCANCELLATION_HAND_BACK_WHERE\b/;

const readsByKind = (call: string) => call.includes("CANCELLED_BOOKING_HAND_BACK");
const forgetsTheExclusion = (call: string) => readsByKind(call) && !call.includes(EXCLUSION);

describe("INV-PAY-117: a cancellation hand-back reader excludes an edit's refund hand-back", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const offenders: string[] = [];
  const sharedFilterReaders = new Set<string>();
  for (const file of sourceFiles(path.join(ROOT, "src"))) {
    const source = readFileSync(file, "utf8");
    for (const call of readCalls(source)) {
      if (SHARED_FILTER.test(blankLiterals(call))) sharedFilterReaders.add(path.relative(ROOT, file));
      if (forgetsTheExclusion(call)) offenders.push(`${path.relative(ROOT, file)}: ${call.slice(0, 80)}`);
    }
  }

  it("finds the readers it polices (a census that matches nothing proves nothing)", () => {
    expect([...sharedFilterReaders]).toEqual(
      expect.arrayContaining([
        "src/lib/card-refund-cap-overflow.ts",
        "src/lib/organisation-late-cash-audit.ts",
        "src/lib/xero-booking-repair-load.ts",
        "src/lib/xero-inbound/organisation-hand-back.ts",
      ]),
    );
  });

  it("the shared filter those readers use is the kind AND the exclusion", () => {
    expect(CANCELLATION_HAND_BACK_WHERE).toEqual({ kind: "CANCELLED_BOOKING_HAND_BACK", ...NOT_NON_CANCELLATION_HAND_BACK_WHERE });
    expect(CANCELLATION_HAND_BACK_WHERE.OR).toHaveLength(2);
  });

  it("catches a read by the bare kind in either shape, the shared filter beside it or not", () => {
    const bare = '{ kind: "CANCELLED_BOOKING_HAND_BACK" }';
    for (const source of [
      `tx.manualRefundTask.findFirst({ where: ${bare} })`,
      `select: { manualRefundTasks: { where: ${bare} } }`,
      `db.manualRefundTask.count({ where: { OR: [CANCELLATION_HAND_BACK_WHERE, ${bare}] } })`,
    ]) {
      expect(readCalls(source).map(forgetsTheExclusion), source).toEqual([true]);
    }
  });

  it("reaches nested relation reads too (#3829): the ledger census loads its tasks through one", () => {
    const store = readFileSync(path.join(ROOT, "src/lib/booking-ledger-projection-census-store.ts"), "utf8");
    expect(readCalls(store).some((call) => call.startsWith("manualRefundTasks:"))).toBe(true);
  });

  it("every read that names the kind spreads the exclusion", () => {
    expect(offenders, "INV-PAY-117: use CANCELLATION_HAND_BACK_WHERE, or spread NOT_NON_CANCELLATION_HAND_BACK_WHERE beside the kind").toEqual([]);
  });
});

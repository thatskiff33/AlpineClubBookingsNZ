/**
 * #4872 (`INV-PAY-150`, `INV-SSOT`): every production planner call passes the
 * superseded-capture hold-back, or is named here with the reason it does not.
 *
 * An empty map is the default and changes nothing, so tests are not in this
 * census. #4879 brought the edit-review card plan and the "Paid another way"
 * close under the rule; the group cancellation is the only exemption, because
 * it cannot reach a superseded capture's charge (`INV-PAY-150`).
 *
 * ALP-1033: a file that plans a card refund also reads the card plan's
 * hold-back (`card-plan-held-back.ts`), which adds the cash open card refund
 * rows still owe, or is named in `PLANS_WITHOUT_OWED_CASH` with its reason.
 * ALP-1047: a door that names its charge instead is pinned per function in
 * `NAMED_SLICE_DOORS`. ALP-1054: the one reader every door reads adds what a
 * card refund with no row has reserved and not yet recorded, so none can read
 * the hold-back without it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = resolve(__dirname, "../../..");
const NAMES = [
  "planStripeRefundAllocation",
  "planCardRefundFromLedger",
  "applyLocalRefundAllocation",
  "foldMirrorRefundIntoLedger",
] as const;

/** file:function → why this call does not pass the hold-back yet. */
const EXEMPT: Record<string, string> = {
  "src/lib/group-cancel.ts:foldMirrorRefundIntoLedger":
    "#4879: an organiser-settled child payment's rows are bank receipts, never a superseded capture's charge",
  "src/lib/group-cancel.ts:applyLocalRefundAllocation":
    "#4879: the group cancellation allocates only over an organiser-settled child's bank receipts",
};

/** The two entry points that turn an amount into a card plan. */
const CARD_PLANNERS = ["planStripeRefundAllocation", "planCardRefundFromLedger"] as const;
const CARD_PLAN_HELD_BACK_MODULE = "@/lib/card-plan-held-back";
/** Its readers of the merged hold-back: a planner file uses one outside its imports, not merely imports from the module. */
const CARD_PLAN_HELD_BACK_READERS = /\b(?:readCardPlanHeldBack|readCardPlanHeldBackAsAdvice|readPlanlessRowCardPlanHeldBack)\b/;
/** The planner's own home, and the hold-back module that places plan-less rows with it. */
const CARD_PLANNER_HOMES = ["src/lib/payment-transactions.ts", "src/lib/card-plan-held-back.ts"];
/**
 * file → why its card plan does not read the cash open card refund rows owe. ALP-1047 took the capacity race off:
 * the charge it just captured is not always the newest, and another row can owe cash on it (`INV-PAY-135`).
 */
const PLANS_WITHOUT_OWED_CASH: Record<string, string> = {};

/**
 * ALP-1047: the doors that name the charge their slice is on rather than calling a planner, so the scan above never
 * sees them, each with whether the function that freezes or sends the slice reads the card plan's hold-back and, where
 * it does not, why. Pinned per function, not per file: the capacity race's read in `payment-reconciliation.ts` does
 * not cover the duplicate capture's slice, which `duplicate-capture-guard.ts` names. ALP-1047 review: the list is
 * checked against a scan (`namedSliceFunctions`) of every `lateCaptureOwnChargeSlice(` caller and every
 * `refundPaymentTransactions(` call with an explicit `allocation`, so a new one cannot go unlisted. A sender of a plan
 * another function froze names that function (`sendsPlanOf`), which must read the hold-back.
 */
type NamedSliceDoor = { file: string; fn: string } & (
  | { readsOwedCash: true }
  | { readsOwedCash: false; sendsPlanOf: { file: string; fn: string } }
  | { readsOwedCash: false; reason: string }
);
/**
 * ALP-1051: a function that reads the card plan's hold-back on its caller's behalf, so a door calling it reads owed cash.
 * Each is checked below to read the hold-back itself (`CARD_PLAN_HELD_BACK_READERS`), so the claim follows the call.
 * ALP-1048: the paid cancellation's claim reads it in its money freeze, which hands the reading to the claim's card plan.
 */
const HELD_BACK_READING_HELPERS = [
  { file: "src/lib/late-capture-free-cash.ts", fn: "lateCaptureSliceFitsFreeCash" },
  { file: "src/lib/booking-cancel.ts", fn: "freezePaidCancellationMoney" },
] as const;
const callsHeldBackReadingHelper = (text: string) => HELD_BACK_READING_HELPERS.some(({ fn }) => new RegExp(`\\b${fn}\\s*\\(`).test(text));
const NAMED_SLICE_DOORS: NamedSliceDoor[] = [
  { file: "src/lib/late-capture-refund-approval.ts", fn: "planLateCaptureApprovalRefund", readsOwedCash: true },
  { file: "src/lib/late-capture-refund-approval.ts", fn: "executeLateCaptureApprovalRefund", readsOwedCash: false, sendsPlanOf: { file: "src/lib/late-capture-refund-approval.ts", fn: "planLateCaptureApprovalRefund" } },
  {
    file: "src/lib/duplicate-capture-guard.ts",
    fn: "judgeCaptureOnPaidBooking",
    readsOwedCash: false,
    reason:
      "ALP-1047 item 2: sized past another row's owed cents, the duplicate's return would leave that row paid out of duplicate money with nothing owing for it; " +
      "an owner decision (#5955). Today the journal refuses the whole-charge slice and the row is left owed for a person (third-duplicate-capture.realdb.test.ts)",
  },
  {
    file: "src/lib/payment-reconciliation.ts",
    fn: "markBookingPaymentSucceeded",
    readsOwedCash: false,
    reason:
      "sends two plans frozen elsewhere: the capacity race's (settleBookingPaymentInTransaction, which reads the hold-back; pinned below) and the " +
      "duplicate capture's (judgeCaptureOnPaidBooking, the exemption above)",
  },
  { file: "src/app/api/admin/refund-requests/[id]/route.ts", fn: "PUT", readsOwedCash: true },
  { file: "src/lib/booking-cancel.ts", fn: "settleCard", readsOwedCash: false, sendsPlanOf: { file: "src/lib/booking-cancel.ts", fn: "claimPaidCancellation" } },
  { file: "src/lib/booking-modification-settlement.ts", fn: "executeBookingModificationRefund", readsOwedCash: false, sendsPlanOf: { file: "src/lib/booking-modification-settlement.ts", fn: "reserveBookingModificationCardRefund" } },
  { file: "src/lib/edit-financial-review-card-refund.ts", fn: "executeEditReviewCardRefund", readsOwedCash: false, sendsPlanOf: { file: "src/lib/edit-financial-review-card-plan.ts", fn: "planEditReviewCardRefund" } },
  { file: "src/lib/payment-recovery.ts", fn: "processBookingModificationRefundOperation", readsOwedCash: true },
  {
    file: "src/lib/payment-recovery.ts",
    fn: "processRefundSupersededPaymentOperation",
    readsOwedCash: false,
    reason: "a superseded capture's own refund: the cash the superseded hold-back sets aside is the cash this row sends (INV-PAY-150)",
  },
  // ALP-1052: both webhook handlers send a late capture's automatic refund through this one function.
  { file: "src/lib/late-capture-own-charge-refund.ts", fn: "refundLateCaptureFromOwnCharge", readsOwedCash: true },
  // ALP-1052 (`INV-PAY-178`): the Xero repair's late-capture refund asks the webhooks' rule of each slice before it sends.
  { file: "src/lib/xero-booking-repair-passes.ts", fn: "applyLateCaptureRefundRepair", readsOwedCash: true },
];

/** The innermost top-level function, in comment-stripped source, that a match at `index` sits in. */
function enclosingFunction(source: string, index: number): string {
  let name = "";
  for (const match of source.matchAll(/^(?:export )?(?:async )?function\s+(\w+)/gm)) {
    if ((match.index ?? 0) > index) break;
    name = match[1] ?? "";
  }
  return name;
}

/** A top-level function's text in comment-stripped source: from its declaration to the next top-level declaration. */
function functionText(source: string, fn: string): string {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${fn}\\b`, "m"));
  if (start < 0) return "";
  const next = source.slice(start + 1).search(/^(?:export |async |function |const |type )/m);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

function productionFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        found.push(relative(ROOT, full).split(sep).join("/"));
      }
    }
  };
  walk(join(ROOT, "src"));
  return found.sort();
}

function argumentText(source: string, openParen: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openParen; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === "\\") {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === "\"" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openParen, i + 1);
    }
  }
  return source.slice(openParen);
}

function passesHoldBack(name: (typeof NAMES)[number], args: string): boolean {
  if (args.includes("heldBackByTransaction")) return true;
  return (name === "foldMirrorRefundIntoLedger" || name === "planCardRefundFromLedger") && args.includes(".byTransaction");
}

describe("every card planner passes the superseded-capture hold-back (#4872)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const calls: Array<{ key: string; passes: boolean }> = [];
  for (const file of productionFiles()) {
    const source = stripComments(readFileSync(join(ROOT, file), "utf8"));
    for (const name of NAMES) {
      const pattern = new RegExp(`\\b${name}\\s*\\(`, "g");
      for (const match of source.matchAll(pattern)) {
        const index = match.index ?? 0;
        if (/function\s*$/.test(source.slice(Math.max(0, index - 40), index))) continue;
        const args = argumentText(source, index + match[0].length - 1);
        calls.push({ key: `${file}:${name}`, passes: passesHoldBack(name, args) });
      }
    }
  }

  it("finds the production callers", () => {
    expect(calls.length).toBeGreaterThan(0);
  });

  it("passes the hold-back, or is a named exemption", () => {
    const missing = calls.filter((call) => !call.passes && EXEMPT[call.key] === undefined);
    expect(missing.map((call) => call.key)).toEqual([]);
  });

  it("sizes a full reduction from the edit cash basis (#4872)", () => {
    const files = [
      "src/lib/booking-guest-acceptance-return-route.ts",
      "src/lib/booking-batch-modification-service.ts",
    ];
    for (const file of files) {
      const source = stripComments(readFileSync(join(ROOT, file), "utf8"));
      expect(source, file).toContain("refundableCashForModification(");
      expect(source, file).not.toContain("refundableCashNetOfOpenHandBacks(");
    }
  });

  // ALP-1035 (`INV-SSOT`): the edit's one cash basis nets the merged hold-back the edit's card plan leaves alone, through
  // its readers, never the superseded part alone or a second sum of the owed card refunds; the quote reads it as advice.
  it("sizes the edit's cash basis past the card plan's merged hold-back, and the quote reads it as advice (ALP-1035)", () => {
    const source = stripComments(readFileSync(join(ROOT, "src/lib/booking-modify-settlement-options.ts"), "utf8"));
    // ALP-1230 (`INV-PAY-195`): the figure before a held refund comes off, which the one basis is read through.
    expect(functionText(source, "refundableCashForModification")).toMatch(/\brefundableCashBesideHeld\(/);
    const options = functionText(source, "refundableCashBesideHeld");
    expect(options).toMatch(/\breadCardPlanHeldBack\(/);
    expect(options).toMatch(/\breadCardPlanHeldBackAsAdvice\(/);
    expect(options).not.toMatch(/\b(?:readSupersededCaptureHeldBack|openCardRefundOwedCents|readOpenCardRefundDebt)\(/);
    const quote = stripComments(readFileSync(join(ROOT, "src/app/api/bookings/[id]/modify-quote/route.ts"), "utf8"));
    expect(quote).toMatch(/calculateModificationSettlementOptions\(\{[^}]*\badvice: true\b/);
  });

  it("reads the card plan's hold-back wherever a card refund is planned, or is a named exemption (ALP-1033)", () => {
    const planning = [...new Set(calls.filter((call) => CARD_PLANNERS.some((name) => call.key.endsWith(`:${name}`))).map((call) => call.key.split(":")[0] ?? ""))]
      .filter((file) => !CARD_PLANNER_HOMES.includes(file));
    const readsHoldBack = (file: string) => {
      const source = stripComments(readFileSync(join(ROOT, file), "utf8"));
      return source.includes(`from "${CARD_PLAN_HELD_BACK_MODULE}"`) && CARD_PLAN_HELD_BACK_READERS.test(source.replace(/^import[^;]*;/gm, ""));
    };
    expect(planning.length).toBeGreaterThan(Object.keys(PLANS_WITHOUT_OWED_CASH).length);
    expect(planning.filter((file) => !readsHoldBack(file) && PLANS_WITHOUT_OWED_CASH[file] === undefined)).toEqual([]);
    for (const file of Object.keys(PLANS_WITHOUT_OWED_CASH)) {
      expect(planning, `${file} no longer plans a card refund; take it off the list`).toContain(file);
      expect(readsHoldBack(file), `${file} now reads the card plan's hold-back; take it off the list`).toBe(false);
    }
  });

  it("pins each door that names its charge to the hold-back decision recorded for it (ALP-1047)", () => {
    const readsHoldBack = (file: string, fn: string) => {
      const text = functionText(stripComments(readFileSync(join(ROOT, file), "utf8")), fn);
      expect(text, `${file}:${fn} is gone; update the list`).not.toBe("");
      return CARD_PLAN_HELD_BACK_READERS.test(text) || callsHeldBackReadingHelper(text);
    };
    for (const helper of HELD_BACK_READING_HELPERS) {
      const text = functionText(stripComments(readFileSync(join(ROOT, helper.file), "utf8")), helper.fn);
      expect(CARD_PLAN_HELD_BACK_READERS.test(text), `${helper.file}:${helper.fn} no longer reads the hold-back itself`).toBe(true);
    }
    for (const door of NAMED_SLICE_DOORS) {
      expect(readsHoldBack(door.file, door.fn), `${door.file}:${door.fn} reads the hold-back: ${door.readsOwedCash ? "kept" : "take it off as an exemption"}`).toBe(door.readsOwedCash);
      if ("sendsPlanOf" in door) expect(readsHoldBack(door.sendsPlanOf.file, door.sendsPlanOf.fn), `${door.fn} sends ${door.sendsPlanOf.fn}'s plan, which no longer reads the hold-back`).toBe(true);
    }
  });

  it("lists every function that names a refund's charge: each lateCaptureOwnChargeSlice caller and explicit refund allocation (ALP-1047 review)", () => {
    const found = new Set<string>();
    for (const file of productionFiles()) {
      const source = stripComments(readFileSync(join(ROOT, file), "utf8"));
      for (const match of source.matchAll(/\b(lateCaptureOwnChargeSlice|refundPaymentTransactions)\s*\(/g)) {
        const index = match.index ?? 0;
        if (/function\s*$/.test(source.slice(Math.max(0, index - 40), index))) continue;
        if (match[1] === "refundPaymentTransactions" && !/\ballocation\s*[:,}]/.test(argumentText(source, index + match[0].length - 1))) continue;
        found.add(`${file}:${enclosingFunction(source, index)}`);
      }
    }
    // The scan itself is live: the webhooks' late-capture refund and the approval's plan are both in it.
    expect(found).toContain("src/lib/late-capture-own-charge-refund.ts:refundLateCaptureFromOwnCharge");
    expect(found).toContain("src/lib/late-capture-refund-approval.ts:planLateCaptureApprovalRefund");
    const listed = new Set(NAMED_SLICE_DOORS.map((door) => `${door.file}:${door.fn}`));
    expect([...found].filter((key) => !listed.has(key)), "name each new door's hold-back decision in NAMED_SLICE_DOORS").toEqual([]);
  });

  it("plans the capacity race on the capture it just took, past the card plan's hold-back it read (ALP-1047)", () => {
    const source = stripComments(readFileSync(join(ROOT, "src/lib/payment-reconciliation.ts"), "utf8"));
    const race = [...source.matchAll(/planStripeRefundAllocation\(\{([\s\S]*?)\}\);/g)].map((call) => call[1] ?? "").filter((args) => args.includes("onlyTransactionIds"));
    expect(race, "the capacity race's plan is no longer on its own capture alone").toHaveLength(1);
    expect(race[0]).toContain("heldBackByTransaction: (await readCardPlanHeldBack(tx, payment.id)).byTransaction");
  });

  it("reads every part in the one reader each door reaches, the refunds in flight with no row included (ALP-1054)", () => {
    const source = stripComments(readFileSync(join(ROOT, "src/lib/card-plan-held-back.ts"), "utf8"));
    const parts = functionText(source, "readCardPlanHeldBackParts");
    // MUTATION: drop the reservations from the one reader and every door plans over a late-capture refund in flight.
    expect(parts).toContain("readUnrowedReservedCents(db, payment, charges, sizedOn.ownSenderKeyPrefix)");
    expect(parts).toMatch(/cardPlanHeldBack\(\{[^}]*\binFlightByTransaction\b[^}]*\}\)/);
    // An open row's own slices are what it owes already: the rule that names them is the runner's own (`INV-SSOT`).
    const unrowed = functionText(source, "readUnrowedReservedCents");
    expect(unrowed).toContain("isOpenCardRefundOperationStatus");
    expect(unrowed).toContain("cardRefundOperationStripeKeyPrefix");
    for (const reader of ["readCardPlanHeldBack", "readCardPlanHeldBackAsAdvice", "readPlanlessRowCardPlanHeldBack"]) {
      expect(functionText(source, reader), `${reader} reads its parts somewhere else`).toContain("readCardPlanHeldBackParts(");
    }
  });

  it("keeps each exemption a real call that does not pass the map yet", () => {
    for (const key of Object.keys(EXEMPT)) {
      const found = calls.filter((call) => call.key === key);
      expect(found, key).toHaveLength(1);
      expect(found[0]?.passes, `${key} now passes the hold-back; take it off the exemption list`).toBe(false);
    }
  });
});

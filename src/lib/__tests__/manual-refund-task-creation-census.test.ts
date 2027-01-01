import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { functionCalls, manualRefundTaskCreationSites, namedFunction } from "./support/manual-refund-task-creation-scan";
import { productionSourceFiles } from "./support/prisma-delegate-read-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * THE TASK-CREATION-SITE CENSUS (#5185, Ledger M4d). Every place production code creates a `ManualRefundTask` row
 * is classified here, keyed `file|function|method|n` (n: how many such calls the function makes), so a new raise
 * site fails until someone decides what the member-money journal records for it:
 *
 * - `posts R05`: a bank or cash hand-back (`isJournalHandBackTask`). Its own enclosing function must call
 *   `postHandBackObligation`, the R05 beside the task, under the same locks; the hand-back census lists a task
 *   raised without it (`HAND_BACK_WITHOUT_EVENT`).
 * - `recorded by another step`: the journal records the money when that step runs, named here and checked: a
 *   step in the same function is called by it (`calls`), and a step elsewhere is a named function that makes the
 *   journal call (`steps`). Every such entry names at least one.
 * - `not a debt`: the task records no member-money refund debt, or one a later milestone owns.
 *
 * Re-counted on main after #4998 merged (#5185): sixteen sites under `src/`, as #4516's plan counted, though one
 * of them is new since (#4851's group close, written by `card-refund-group-paid-another-way-xero.ts` since #5267) and
 * is not a debt; plus the demo seed.
 */
type Entry =
  | { class: "posts R05"; reason: string }
  | { class: "recorded by another step"; reason: string; calls?: string; steps?: ReadonlyArray<{ file: string; fn: string; calls: string }> }
  | { class: "not a debt"; reason: string };

const SITES: Record<string, Entry> = {
  // #4927: this create and its `postHandBackObligation` moved together out of `performBookingCancellation` into
  // `writePaidCancellationRoute`, which the paid claim calls inside its transaction. Still one site, still posts R05.
  "src/lib/booking-cancel.ts|writePaidCancellationRoute|create|1": { class: "posts R05", reason: "a cash or bank cancellation's hand-back" },
  "src/lib/cancel-card-refund-shortfall.ts|raiseCardShortfallPart|createMany|1": { class: "posts R05", reason: "a card refund shortfall's bank part or part to check" },
  "src/lib/edit-refund-hand-back.ts|raiseEditRefundHandBackIfOwed|createMany|1": { class: "posts R05", reason: "an edit's refund paid back by hand" },
  "src/lib/edit-refund-hand-back.ts|raiseRefundRequestHandBack|createMany|1": { class: "posts R05", reason: "an approved refund request's bank part, its concession against goodwill" },
  "src/lib/xero-inbound/count-second-refund.ts|answerCheckedTaskAsSecondRefund|create|1": { class: "posts R05", reason: "what a second refund leaves owed of a task whose debt its dismissal withdrew whole (ALP-1230)" },
  "src/lib/xero-inbound/later-cash-hand-back.ts|oweLaterCashAfterCancel|create|1": { class: "posts R05", reason: "a further bank transfer on a cancelled booking's invoice, past what was already credited or owed back (ALP-1117)" },
  "src/lib/xero-inbound/organisation-hand-back.ts|handBackOrganisationLateCash|create|1": { class: "posts R05", reason: "an organisation's late cash on a booking already cancelled, or cancelled by it with no beds left (ALP-1111)" },
  "src/lib/card-refund-paid-another-way.ts|closeCardRefundPaidAnotherWay|create|1": {
    class: "recorded by another step", calls: "closePaidAnotherWayRest",
    reason: "a card refund closed as paid another way: the close record's R14 and any kept rest's close-out (M4c)",
  },
  "src/lib/late-capture-refund-hold.ts|holdLateCaptureForTreasurerIfRequired|create|1": {
    class: "recorded by another step",
    steps: [
      { file: "src/lib/late-capture-refund-approval.ts", fn: "persistLateCaptureApprovalRefundDebt", calls: "postRefundObligation" },
      { file: "src/lib/late-capture-refund-approval.ts", fn: "prepareLateCaptureDecision", calls: "closeKeptCaptureReturn" },
      { file: "src/lib/late-capture-refund-approval.ts", fn: "prepareLateCaptureDecision", calls: "postKeptCapture" },
    ],
    reason: "a late capture held for the treasurer: approving it posts the capture-return R05, keeping it closes that R05 and posts the keep (kept-capture)",
  },
  // #5267: both group kinds' bank close records, per-joiner and one per joiner of an old whole-group refund, are written here.
  "src/lib/card-refund-group-paid-another-way-xero.ts|recordGroupCardRefundBankClose|create|1": { class: "not a debt", reason: "an organiser child's card refund closed by bank: the debt was posted with its card refund row, and a per-joiner close pays it (R14, M6b); an old whole-group refund has no debt in the journal and its close posts none (M9, #4521)" },
  "src/lib/edit-financial-review.ts|raiseEditFinancialReviewTask|create|1": { class: "not a debt", reason: "an edit financial review: its closure posts R21, or R05 scope review when closed by hand" },
  "src/lib/internet-banking-part-payment-at-cancel.ts|raisePartPaymentReviewTask|create|1": { class: "not a debt", reason: "a part-payment review records money settled in Xero, never an amount owed back" },
  "src/lib/deleted-booking-modification-payment.ts|raiseDeletedBookingModificationRefundTask|create|1": { class: "not a debt", reason: "#2700's change payment captured on a deleted booking: a late capture's own question" },
  "src/lib/deleted-booking-modification-payment.ts|recordAutomaticCancelledBookingRefundTask|create|1": { class: "not a debt", reason: "an automatic late capture's record: its refund defers its R05 to the sender (M4c)" },
  "src/lib/organiser-extra-raced-cash.ts|reserveOrganiserExtraRacedCash|create|1": { class: "posts R05", reason: "cash the organiser paid on a joiner's later invoice that its waiver must hand back (M6b, #4518)" },
  "src/lib/group-organiser-hand-back.ts|recordGroupOrganiserHandBackShare|create|2": {
    class: "recorded by another step",
    steps: [{ file: "src/lib/group-cancel.ts", fn: "settleGroupBookingOnOrganiserCancel", calls: "postHandBackObligation" }],
    reason: "a group organiser's hand-back: the claim that adds a joiner's share posts that joiner's R05 (M6b, #4518)",
  },
  "src/lib/bank-refund-void-follow-up.ts|undoUnderLocks|createMany|1": { class: "not a debt", reason: "a voided bank refund note's follow-up (M10, decision D2)" },
  "prisma/demo-seed.ts|main|create|1": { class: "not a debt", reason: "synthetic demo seed only; no journal is posted for demo data" },
};

/** Every creation site in production code, counted per function, with its enclosing function. */
function census() {
  const counts = new Map<string, { n: number; enclosing: ts.Node | null }>();
  for (const file of productionSourceFiles(process.cwd())) {
    for (const site of manualRefundTaskCreationSites(file, readFileSync(file, "utf8"))) {
      const seen = counts.get(site.key);
      counts.set(site.key, { n: (seen?.n ?? 0) + 1, enclosing: site.enclosing });
    }
  }
  return new Map([...counts].map(([key, { n, enclosing }]) => [`${key}|${n}`, enclosing]));
}

describe("#5185 task-creation-site census: every ManualRefundTask raise is classified for the member-money journal", () => {
  it("classifies every creation site, with no stale entry and no raw insert", () => {
    const found = census();
    expect([...found.keys()].sort()).toEqual(Object.keys(SITES).sort());
    expect([...found.keys()].filter((key) => key.includes("|raw-sql|"))).toEqual([]);
    // Eighteen calls under src/ (#5185's re-count, and ALP-1230's rest of a checked refund, and ALP-1117's later transfer): each key's last part is how many its function makes.
    expect(Object.keys(SITES).filter((key) => key.startsWith("src/")).reduce((sum, key) => sum + Number(key.split("|").at(-1)), 0)).toBe(18);
    for (const entry of Object.values(SITES)) expect(entry.reason.length).toBeGreaterThan(20);
  }, CENSUS_TIMEOUT_MS);

  it("a site that posts R05 calls postHandBackObligation in its own function; another step's site calls the step it names", () => {
    const found = census();
    for (const [key, entry] of Object.entries(SITES)) {
      const callee = entry.class === "posts R05" ? "postHandBackObligation" : entry.class === "recorded by another step" ? entry.calls : undefined;
      if (!callee) continue;
      const enclosing = found.get(key);
      expect(enclosing, key).toBeTruthy();
      expect(functionCalls(enclosing!, callee), `${key} must call ${callee}`).toBe(true);
    }
  }, CENSUS_TIMEOUT_MS);

  it("a site recorded by another step names that step, and each step it names elsewhere makes its journal call", () => {
    for (const [key, entry] of Object.entries(SITES)) {
      if (entry.class !== "recorded by another step") continue;
      expect(Boolean(entry.calls) || (entry.steps?.length ?? 0) > 0, `${key} names no step`).toBe(true);
      for (const step of entry.steps ?? []) {
        const fn = namedFunction(step.file, readFileSync(step.file, "utf8"), step.fn);
        expect(fn, `${step.file} has no function ${step.fn}`).toBeTruthy();
        expect(functionCalls(fn!, step.calls), `${step.file}|${step.fn} must call ${step.calls}`).toBe(true);
      }
    }
  });

  it("finds a direct, bracket, constant-keyed, aliased, destructured, nested and raw creation, and no read", () => {
    for (const write of [
      "tx.manualRefundTask.create({ data })",
      "tx.manualRefundTask.createMany({ data, skipDuplicates: true })",
      'tx["manualRefundTask"].create({ data })',
      'const model = "manualRefundTask"; tx[model].upsert({ where, create, update })',
      "const tasks = tx.manualRefundTask; tasks.create({ data })",
      "const { manualRefundTask: tasks } = tx; tasks.createMany({ data })",
      "tx.booking.update({ where, data: { manualRefundTasks: { create: { reason } } } })",
      'tx.$executeRaw`INSERT INTO "ManualRefundTask" ("id") VALUES (${id})`',
    ]) expect(manualRefundTaskCreationSites("new.ts", write), write).toHaveLength(1);
    expect(manualRefundTaskCreationSites("new.ts", "tx.manualRefundTask.findMany({ where: { status: \"OPEN\" } })")).toEqual([]);
    expect(manualRefundTaskCreationSites("new.ts", "tx.manualRefundTask.updateMany({ where, data })")).toEqual([]);
  });

  it("names the function a site is in, and whether that function calls the poster", () => {
    const [site] = manualRefundTaskCreationSites("new.ts", "async function raiseIt(tx) { const task = await tx.manualRefundTask.create({ data }); await postHandBackObligation(tx, journal, task); }");
    expect(site!.key).toBe("new.ts|raiseIt|create");
    expect(functionCalls(site!.enclosing!, "postHandBackObligation")).toBe(true);
    const [skipped] = manualRefundTaskCreationSites("new.ts", "const raiseIt = async (tx) => { await tx.manualRefundTask.create({ data }); };");
    expect(skipped!.key).toBe("new.ts|raiseIt|create");
    expect(functionCalls(skipped!.enclosing!, "postHandBackObligation")).toBe(false);
    const text = "export async function stepOne(tx) { await postKeptCapture(tx); }\nconst stepTwo = async (tx) => { await other(tx); };";
    expect(functionCalls(namedFunction("new.ts", text, "stepOne")!, "postKeptCapture")).toBe(true);
    expect(functionCalls(namedFunction("new.ts", text, "stepTwo")!, "postKeptCapture")).toBe(false);
    expect(namedFunction("new.ts", text, "missing")).toBeNull();
  });
});

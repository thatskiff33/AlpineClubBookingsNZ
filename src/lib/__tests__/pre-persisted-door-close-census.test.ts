// ALP-1006 fix round (`INV-PAY-130`, `INV-SSOT`): WHO MAY CLOSE A PRE-PERSISTED DOOR'S CARD REFUND ROW.
//
// A door that writes its card refund's row before Stripe is asked closes it through `closeDoorRow`. The appeal, the
// cancellation and the booking edit close through the one shared settle (`settlePrePersistedCardRefundRow`), which
// marks each made slice with the refund that made it, as the runner does on their rows. A close that does not mark
// leaves "Refunds owed" to match the refund by amount to the newest open row with a same-sized slice - an equal
// appeal's row raised while the refund was in flight - and the refund cash cap (`INV-PAY-118`) reads too high.
//
// So every close is pinned - `closeDoorRow`, the plan-fenced write `closePrePersistedRefundRow` and each door's
// `mark<Door>RecoverySucceeded` - to the shared settle, the four doors that still close unmarked and are the recorded
// follow-up (Sekreton ALP-1012), and the legacy group settlement refund (a plan-less row). A new caller fails here:
// move the new door onto the settle (and into `SETTLED_PRE_PERSISTED_DOORS`) instead. When ALP-1012 moves one of the
// four, delete its entries.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { relativeSource, sourceFiles } from "./support/booking-guest-night-writer-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const DEFINITION = "src/lib/pre-persisted-refund-close.ts";

/**
 * The three ways a pre-persisted refund row is closed `SUCCEEDED` outside the runner: `closeDoorRow` (the door's close
 * with its lost-close read-back), the plan-fenced write itself (`closePrePersistedRefundRow`), and each door's named
 * close (`mark<Door>RecoverySucceeded`). A door that calls the write or a named close directly skips the settle's mark
 * as surely as one that calls `closeDoorRow`, so all three are pinned.
 */
const CLOSE_NAME = /^(?:closeDoorRow|closePrePersistedRefundRow|mark\w*RecoverySucceeded)$/;

/** Each allowed reference, by `file#name`: how many, and why. A new one fails until it says why here. */
const ALLOWED_CALLERS: Record<string, { references: number; why: string }> = {
  "src/lib/pre-persisted-refund-settle.ts#closeDoorRow": {
    references: 1,
    why: "the one shared settle: the appeal, the cancellation and the booking edit, each made slice marked on close",
  },
  "src/lib/pre-persisted-refund-settle.ts#closePrePersistedRefundRow": {
    references: 2,
    why: "the settle's close write, its type and its default; called with Stripe's answers, so it marks",
  },
  "src/lib/booking-cancel.ts#markBookingCancellationRefundRecoverySucceeded": {
    references: 1,
    why: "handed to the shared settle as the cancellation's close; the settle passes the marks",
  },
  "src/lib/booking-modification-settlement.ts#markBookingModificationRefundRecoverySucceeded": {
    references: 1,
    why: "handed to the shared settle as the edit's close; the settle passes the marks",
  },
  "src/lib/payment-recovery.ts#closePrePersistedRefundRow": {
    references: 10,
    why: "the named closes of the cancellation, edit, edit review, capacity race and duplicate capture: each typed as and defined by this write",
  },
  "src/lib/edit-financial-review-card-refund.ts#closeDoorRow": { references: 1, why: "the edit financial review: closes unmarked, Sekreton ALP-1012" },
  "src/lib/edit-financial-review-card-refund.ts#markEditFinancialReviewRefundRecoverySucceeded": {
    references: 1,
    why: "the edit financial review's close, unmarked, Sekreton ALP-1012",
  },
  "src/lib/late-capture-refund-approval.ts#closeDoorRow": {
    references: 1,
    why: "the treasurer-approved late capture: closes an untouched row unmarked, Sekreton ALP-1012",
  },
  "src/lib/late-capture-refund-approval.ts#closePrePersistedRefundRow": {
    references: 1,
    why: "the late capture's untouched-only close, unmarked, Sekreton ALP-1012",
  },
  "src/lib/late-capture-refund-approval.ts#markLateCaptureApprovalRefundRecoverySucceeded": {
    references: 1,
    why: "the late capture's close, unmarked, Sekreton ALP-1012",
  },
  "src/lib/payment-reconciliation.ts#closeDoorRow": { references: 2, why: "the duplicate capture and the capacity race: close unmarked, Sekreton ALP-1012" },
  "src/lib/payment-reconciliation.ts#markDuplicateCaptureRefundRecoverySucceeded": { references: 1, why: "the duplicate capture's close, unmarked, Sekreton ALP-1012" },
  "src/lib/payment-reconciliation.ts#markCapacityClaimFailedRefundRecoverySucceeded": { references: 1, why: "the capacity race's close, unmarked, Sekreton ALP-1012" },
  "src/lib/group-cancel.ts#markGroupSettlementRefundRecoverySucceeded": {
    references: 1,
    why: "the legacy group settlement refund (plans frozen before #3653): a key-only close of a plan-less row, nothing to mark",
  },
};

type Reference = { file: string; name: string; line: number; kind: "reference" | "aliased-import" };

/** Every use of a close (`CLOSE_NAME`) in one file's code (comments are not code), declarations and plain imports aside. */
function closeReferences(file: string, code: string): Reference[] {
  if (!/closeDoorRow|closePrePersistedRefundRow|RecoverySucceeded/.test(code)) return [];
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const found: Reference[] = [];
  const at = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) {
      // `import { closeDoorRow as close }` would hide every later call from the count.
      const imported = node.propertyName?.text;
      if (imported && CLOSE_NAME.test(imported)) found.push({ file, name: imported, line: at(node), kind: "aliased-import" });
      return;
    }
    // A declaration's own name is not a use of it; its body is read.
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && ts.isIdentifier(node.name) && CLOSE_NAME.test(node.name.text)) {
      ts.forEachChild(node, (child) => { if (child !== node.name) visit(child); });
      return;
    }
    if (ts.isIdentifier(node) && CLOSE_NAME.test(node.text)) found.push({ file, name: node.text, line: at(node), kind: "reference" });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("ALP-1006: a pre-persisted row is closed only by the shared settle, the four unmarked doors of ALP-1012 and the legacy group refund", () => {
  it("counts a call, a property call and a passed reference; skips comments, plain imports and the definition", () => {
    expect(closeReferences("src/lib/new-door.ts", `
      import { closeDoorRow } from "@/lib/pre-persisted-refund-close";
      // closeDoorRow(lost, close) in a comment
      await closeDoorRow(lost, close);
      await closePlumbing.closeDoorRow(lost, close);
      const later = [closeDoorRow];
    `).map(({ line, kind }) => [line, kind])).toEqual([[4, "reference"], [5, "reference"], [6, "reference"]]);
    expect(closeReferences(DEFINITION, "export async function closeDoorRow(lost, close) { return close(lost.idempotencyKey); }")).toEqual([]);
  });

  it("counts a direct call of the close write or a door's named close, never its own declaration", () => {
    expect(closeReferences("src/lib/new-door.ts", `
      export const markNewDoorRefundRecoverySucceeded = (args) => closePrePersistedRefundRow(args);
      await markNewDoorRefundRecoverySucceeded({ idempotencyKey, sentPlan });
    `).map(({ line, name }) => [line, name])).toEqual([[2, "closePrePersistedRefundRow"], [3, "markNewDoorRefundRecoverySucceeded"]]);
  });

  it("flags an aliased import, which would hide its calls from the count", () => {
    expect(closeReferences("src/lib/new-door.ts", 'import { closeDoorRow as close } from "@/lib/pre-persisted-refund-close";'))
      .toEqual([{ file: "src/lib/new-door.ts", name: "closeDoorRow", line: 1, kind: "aliased-import" }]);
  });

  it("no other production file closes a pre-persisted door's row", () => {
    const files = sourceFiles().map((file) => ({ file, relative: relativeSource(file) })).filter(({ relative }) => relative.startsWith("src/"));
    const paths = files.map(({ relative }) => relative);
    expect(paths, "the source walk missed the definition").toContain(DEFINITION);
    for (const allowed of Object.keys(ALLOWED_CALLERS)) expect(paths, `the source walk missed ${allowed}`).toContain(allowed.split("#")[0]);

    const references = files.flatMap(({ file, relative }) => closeReferences(relative, readFileSync(file, "utf8")));
    expect(references.filter(({ kind }) => kind === "aliased-import"), "import a close under its own name").toEqual([]);
    const byFile: Record<string, number> = {};
    for (const { file, name } of references) byFile[`${file}#${name}`] = (byFile[`${file}#${name}`] ?? 0) + 1;
    expect(
      byFile,
      "a new pre-persisted door closes through the shared settle (`settlePrePersistedCardRefundRow`), which marks each made slice; see the header",
    ).toEqual(Object.fromEntries(Object.entries(ALLOWED_CALLERS).map(([file, { references: count }]) => [file, count])));
  }, CENSUS_TIMEOUT_MS);
});

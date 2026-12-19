// ALP-1006 fix round (`INV-PAY-130`, `INV-SSOT`): WHO MAY CLOSE A PRE-PERSISTED DOOR'S CARD REFUND ROW.
//
// A door that writes its card refund's row before Stripe is asked closes it through `closeDoorRow`. The appeal, the
// cancellation and the booking edit close through the one shared settle (`settlePrePersistedCardRefundRow`), which
// marks each made slice with the refund that made it, as the runner does on their rows. A close that does not mark
// leaves "Refunds owed" to match the refund by amount to the newest open row with a same-sized slice - an equal
// appeal's row raised while the refund was in flight - and the refund cash cap (`INV-PAY-118`) reads too high.
//
// So the callers of `closeDoorRow` are pinned: the shared settle, plus the four doors that still close unmarked and
// are the recorded follow-up (Sekreton ALP-1012). A fifth caller fails here: move the new door onto the settle (and
// into `SETTLED_PRE_PERSISTED_DOORS`) instead. When ALP-1012 moves one of the four, delete its entry.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { relativeSource, sourceFiles } from "./support/booking-guest-night-writer-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const DEFINITION = "src/lib/pre-persisted-refund-close.ts";

/** Each allowed caller file, how many `closeDoorRow` references it holds, and why. */
const ALLOWED_CALLERS: Record<string, { references: number; why: string }> = {
  "src/lib/pre-persisted-refund-settle.ts": {
    references: 1,
    why: "the one shared settle: the appeal, the cancellation and the booking edit, each made slice marked on close",
  },
  "src/lib/edit-financial-review-card-refund.ts": {
    references: 1,
    why: "the edit financial review: closes unmarked, Sekreton ALP-1012",
  },
  "src/lib/late-capture-refund-approval.ts": {
    references: 1,
    why: "the treasurer-approved late capture: closes an untouched row unmarked, Sekreton ALP-1012",
  },
  "src/lib/payment-reconciliation.ts": {
    references: 2,
    why: "the duplicate capture and the capacity race: close unmarked, Sekreton ALP-1012",
  },
};

type Reference = { file: string; line: number; kind: "reference" | "aliased-import" };

/** Every use of `closeDoorRow` in one file's code (comments are not code), its definition and plain imports aside. */
function closeDoorRowReferences(file: string, code: string): Reference[] {
  if (!code.includes("closeDoorRow")) return [];
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const found: Reference[] = [];
  const at = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) {
      // `import { closeDoorRow as close }` would hide every later call from the count.
      if (node.propertyName?.text === "closeDoorRow") found.push({ file, line: at(node), kind: "aliased-import" });
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "closeDoorRow" && file === DEFINITION) {
      if (node.body) ts.forEachChild(node.body, visit);
      return;
    }
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === "closeDoorRow") {
      found.push({ file, line: at(node), kind: "reference" });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("ALP-1006: the callers of closeDoorRow are the shared settle and the four unmarked doors of ALP-1012", () => {
  it("counts a call, a property call and a passed reference; skips comments, plain imports and the definition", () => {
    expect(closeDoorRowReferences("src/lib/new-door.ts", `
      import { closeDoorRow } from "@/lib/pre-persisted-refund-close";
      // closeDoorRow(lost, close) in a comment
      await closeDoorRow(lost, close);
      await closePlumbing.closeDoorRow(lost, close);
      const later = [closeDoorRow];
    `).map(({ line, kind }) => [line, kind])).toEqual([[4, "reference"], [5, "reference"], [6, "reference"]]);
    expect(closeDoorRowReferences(DEFINITION, "export async function closeDoorRow(lost, close) { return close(lost.idempotencyKey); }")).toEqual([]);
  });

  it("flags an aliased import, which would hide its calls from the count", () => {
    expect(closeDoorRowReferences("src/lib/new-door.ts", 'import { closeDoorRow as close } from "@/lib/pre-persisted-refund-close";'))
      .toEqual([{ file: "src/lib/new-door.ts", line: 1, kind: "aliased-import" }]);
  });

  it("no other production file closes a pre-persisted door's row", () => {
    const files = sourceFiles().map((file) => ({ file, relative: relativeSource(file) })).filter(({ relative }) => relative.startsWith("src/"));
    const paths = files.map(({ relative }) => relative);
    expect(paths, "the source walk missed the definition").toContain(DEFINITION);
    for (const allowed of Object.keys(ALLOWED_CALLERS)) expect(paths, `the source walk missed ${allowed}`).toContain(allowed);

    const references = files.flatMap(({ file, relative }) => closeDoorRowReferences(relative, readFileSync(file, "utf8")));
    expect(references.filter(({ kind }) => kind === "aliased-import"), "import closeDoorRow under its own name").toEqual([]);
    const byFile: Record<string, number> = {};
    for (const { file } of references) byFile[file] = (byFile[file] ?? 0) + 1;
    expect(
      byFile,
      "a new pre-persisted door closes through the shared settle (`settlePrePersistedCardRefundRow`), which marks each made slice; see the header",
    ).toEqual(Object.fromEntries(Object.entries(ALLOWED_CALLERS).map(([file, { references: count }]) => [file, count])));
  }, CENSUS_TIMEOUT_MS);
});

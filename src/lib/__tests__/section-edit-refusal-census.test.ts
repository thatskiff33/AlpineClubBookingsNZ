// Every staged section reads a refused reply through the shared helpers
// (#5347, `INV-SSOT-001`).
//
// `src/hooks/use-section-edit-state.ts` owns the one reading of a refused
// reply: `saveRefusalFromResponse` / `saveRefusalFromBody` for a save,
// `loadRefusalFromResponse` / `loadRefusalFromBody` for a load. A worded 403
// ("Confirm it's you before continuing.") keeps its own sentence, a bare or
// unreadable 403 becomes the shared reason (or the card's view-forbidden
// sentence on a load), and every other status follows one rule. A card that
// maps a 403 itself overwrites the worded refusal, and nothing else notices:
// the card still shows a sentence. This census does.
//
// `ForbiddenSaveError` is not exported, so the compiler already refuses a card
// that constructs it. What a compiler cannot see is a card that tests the
// status itself and throws its own copy, or reads the reply with the generic
// `apiRefusalFromResponse`, which shows the bare word "Forbidden". So in every
// file that calls `useSectionEditState`:
//
//  - a `403` status test must hand the reply to a shared helper on the same
//    line or the next (`if (res.status === 403) throw await
//    saveRefusalFromResponse(...)` keeps a step's own sentence for the other
//    statuses), or to `wordedForbiddenRefusal` with the card's own copy as the
//    fallback, as the roster editor does with a body it has already parsed;
//  - `apiRefusalFromResponse` and `ADMIN_FORBIDDEN_SAVE_REASON` never appear:
//    the hook names the shared reason, and a write outside the hook words its
//    failure with `saveErrorMessage`.
//
// It reads the tree from disk, so `pnpm run test:related` cannot reach it — run
// it by name (`pnpm run test:named`) when a section adopts the hook.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const HOOK = "src/hooks/use-section-edit-state.ts";

/** The calls that apply the shared reading of a refused 403. */
const SHARED_READER =
  /\b(?:saveRefusalFromResponse|loadRefusalFromResponse|saveRefusalFromBody|loadRefusalFromBody|wordedForbiddenRefusal)\s*\(/;

const STATUS_403_TEST = /\bstatus\s*[!=]==?\s*403\b|\b403\s*[!=]==?\s*[\w.]*status\b/;

const FORBIDDEN_IN_ADOPTER: ReadonlyArray<{ pattern: RegExp; why: string }> = [
  {
    pattern: /\bapiRefusalFromResponse\b/,
    why: "reads a bare 403 as the word \"Forbidden\"; use saveRefusalFromResponse or loadRefusalFromResponse",
  },
  {
    pattern: /\bADMIN_FORBIDDEN_SAVE_REASON\b/,
    why: "the hook names the shared reason; throw what saveRefusalFromResponse returns, and word a write outside the hook with saveErrorMessage",
  },
];

const FAILURE =
  "INV-SSOT-001 / #5347: a staged section reads a refused reply through " +
  "`saveRefusalFromResponse` / `loadRefusalFromResponse` (or their `FromBody` " +
  "forms) in `src/hooks/use-section-edit-state.ts`, never its own 403 mapping, " +
  "so a worded 403 keeps its sentence on every card.";

/** Every line of `source` (comments already stripped) breaking the rules. */
function refusalViolations(source: string, { adopter }: { adopter: boolean }): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  lines.forEach((line, index) => {
    const where = `line ${index + 1}`;
    if (/\bForbiddenSaveError\b/.test(line)) {
      found.push(`${where}: ForbiddenSaveError outside the hook`);
    }
    if (!adopter) return;
    if (STATUS_403_TEST.test(line)) {
      const window = `${line}\n${lines[index + 1] ?? ""}`;
      if (!SHARED_READER.test(window)) {
        found.push(`${where}: a 403 status test that does not call a shared refusal reader`);
      }
    }
    for (const { pattern, why } of FORBIDDEN_IN_ADOPTER) {
      if (pattern.test(line)) found.push(`${where}: ${pattern.source} — ${why}`);
    }
  });
  return found;
}

function trackedSources(): string[] {
  const listing = execFileSync("git", ["ls-files", "-z", "src"], {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listing
    .split("\0")
    .filter(Boolean)
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => !file.includes("__tests__/") && !/\.test\.tsx?$/.test(file))
    .filter((file) => file !== HOOK)
    .sort();
}

function read(file: string) {
  return stripComments(fs.readFileSync(path.join(process.cwd(), file), "utf8"));
}

describe("section-edit refusal census (#5347)", () => {
  it(
    "no source maps a 403 itself, and no staged section reads a refusal past the shared helpers",
    () => {
      const violations: string[] = [];
      let adopters = 0;
      for (const file of trackedSources()) {
        const source = read(file);
        const adopter = /\buseSectionEditState\s*[<(]/.test(source);
        if (adopter) adopters += 1;
        for (const v of refusalViolations(source, { adopter })) violations.push(`${file} ${v}`);
      }
      // A discovery that silently finds nothing would pass every file.
      expect(adopters).toBeGreaterThanOrEqual(30);
      expect(violations, FAILURE).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  describe("refuses each shape it exists for", () => {
    it("a card constructing ForbiddenSaveError, adopter or not", () => {
      const source = "if (!res.ok) throw new ForbiddenSaveError();";
      expect(refusalViolations(source, { adopter: true })).toHaveLength(1);
      expect(refusalViolations(source, { adopter: false })).toHaveLength(1);
    });

    it("a save callback testing the status and throwing its own copy", () => {
      const source = [
        "if (!res.ok) {",
        "  if (res.status === 403) throw new ApiRefusalError(PERMISSION_COPY);",
        "  throw new ApiRefusalError(SAVE_FALLBACK);",
        "}",
      ].join("\n");
      expect(refusalViolations(source, { adopter: true })).toEqual([
        "line 2: a 403 status test that does not call a shared refusal reader",
      ]);
    });

    it("the reversed comparison and a negated test", () => {
      expect(
        refusalViolations("if (403 === res.status) setError(COPY);", { adopter: true }),
      ).toHaveLength(1);
      expect(
        refusalViolations("if (response.status !== 403) return;\nsetError(COPY);", {
          adopter: true,
        }),
      ).toHaveLength(1);
    });

    it("the shared reason named in a card", () => {
      const source =
        "if (res.status === 403) {\n  throw new ApiRefusalError(ADMIN_FORBIDDEN_SAVE_REASON);\n}";
      expect(refusalViolations(source, { adopter: true })).toEqual([
        "line 1: a 403 status test that does not call a shared refusal reader",
        expect.stringContaining("line 2: \\bADMIN_FORBIDDEN_SAVE_REASON\\b"),
      ]);
    });

    it("the generic reader that shows the bare word", () => {
      const source = "if (!res.ok) throw await apiRefusalFromResponse(res, SAVE_FALLBACK);";
      expect(refusalViolations(source, { adopter: true })).toHaveLength(1);
    });
  });

  describe("allows the shapes the cards use", () => {
    it("every refusal through the save helper", () => {
      const source = "if (!res.ok) throw await saveRefusalFromResponse(res, SAVE_FALLBACK);";
      expect(refusalViolations(source, { adopter: true })).toEqual([]);
    });

    it("a 403 handed to the helper on the next line", () => {
      const source = [
        "if (freshRes.status === 403) {",
        "  throw await saveRefusalFromResponse(freshRes, TOGGLE_FAIL_MESSAGE);",
        "}",
      ].join("\n");
      expect(refusalViolations(source, { adopter: true })).toEqual([]);
    });

    it("a parsed body read for its worded 403, with the card's copy as fallback", () => {
      const source = [
        "const message = response.status === 403",
        "  ? wordedForbiddenRefusal(errorBody)?.message ?? PERMISSION_COPY",
        "  : NETWORK_COPY",
      ].join("\n");
      expect(refusalViolations(source, { adopter: true })).toEqual([]);
    });

    it("a page off the hook is held only to the constructor rule", () => {
      const source = "if (res.status === 403) setForbiddenSave(true);";
      expect(refusalViolations(source, { adopter: false })).toEqual([]);
    });
  });
});

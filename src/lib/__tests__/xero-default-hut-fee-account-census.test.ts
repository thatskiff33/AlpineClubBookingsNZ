/**
 * ONE SPELLING of the default hut-fee account code (#5703, `INV-SSOT`;
 * `INV-CONFIG-001`): `DEFAULT_HUT_FEE_ACCOUNT_CODE` in
 * `xero-account-mapping-keys.ts`. A Xero sender that fell back to, or compared
 * against, a bare `"200"` of its own would keep coding its line to the old
 * account if the default ever changed or became a per-club seed default, and
 * no other test would notice. Every non-test file under `src/lib` is read with
 * its comments blanked; a quoted `200` outside the files below fails.
 * Disk-scanning: run by name.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = process.cwd();
const LIB = join(ROOT, "src", "lib");
const DEFINITION = "src/lib/xero-account-mapping-keys.ts";

/** `"200"`, `'200'` or `` `200` ``: the literal in any quote. */
const BARE_LITERAL = /(["'`])200\1/g;

/**
 * Files whose quoted `200` is not the fallback, each with its reason.
 * `required` entries must still hold the literal, so a stale one fails;
 * the pending entry is allowed to disappear once its own pull request lands.
 */
const EXEMPT: ReadonlyArray<{ file: string; why: string; required: boolean }> = [
  { file: DEFINITION, why: "the one definition, DEFAULT_HUT_FEE_ACCOUNT_CODE", required: true },
  {
    file: "src/lib/xero-mock-endpoint.ts",
    why: "a row in the gated mock Xero tenant's fixture chart of accounts, not a fallback a line is coded with",
    required: true,
  },
  {
    file: "src/lib/organiser-extra-adjustment.ts",
    why: "pending: #5696 replaces this fallback with the shared helper; remove this entry when it merges",
    required: false,
  },
];

function libSourceFiles(dir: string = LIB): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : libSourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

function bareLiteralLines(source: string): string[] {
  return stripComments(source)
    .split("\n")
    .flatMap((line, index) => (line.match(BARE_LITERAL) ? [`${index + 1}: ${line.trim()}`] : []));
}

const scanned = libSourceFiles().map((path) => ({
  file: relative(ROOT, path).split(sep).join("/"),
  hits: bareLiteralLines(readFileSync(path, "utf8")),
}));

describe("the default hut-fee account code has one spelling (#5703)", () => {
  it("is never a bare \"200\" in src/lib outside the exempt files", () => {
    const exempt = new Set(EXEMPT.map(({ file }) => file));
    const offenders = scanned
      .filter(({ file, hits }) => hits.length > 0 && !exempt.has(file))
      .flatMap(({ file, hits }) => hits.map((hit) => `${file}:${hit}`));
    expect(offenders, "use DEFAULT_HUT_FEE_ACCOUNT_CODE (or hutFeeMappingLineCodes) instead of a bare \"200\"").toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("is defined once, by the constant", () => {
    const definition = scanned.find(({ file }) => file === DEFINITION);
    expect(definition?.hits).toEqual([expect.stringContaining("export const DEFAULT_HUT_FEE_ACCOUNT_CODE = \"200\";")]);
  });

  it("names no stale exemption", () => {
    const stale = EXEMPT.filter(({ required }) => required)
      .filter(({ file }) => !scanned.some((entry) => entry.file === file && entry.hits.length > 0))
      .map(({ file }) => file);
    expect(stale).toEqual([]);
  });

  it("is not vacuous: the walk reaches the Xero senders, and the matcher catches each spelling", () => {
    const files = scanned.map(({ file }) => file);
    expect(files).toContain("src/lib/xero-credit-notes.ts");
    expect(files).toContain("src/lib/member-money/internal/primary-invoice-plan.ts");
    expect(bareLiteralLines('const code = mapping.code ?? "200";')).toHaveLength(1);
    expect(bareLiteralLines("if (code !== '200') {}")).toHaveLength(1);
    expect(bareLiteralLines("// the default \"200\" in prose\nconst status = 200;")).toEqual([]);
  });
});

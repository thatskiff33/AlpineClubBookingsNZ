import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * THE OFFICER'S NOMINATOR WORDING STAYS ON THE OFFICER PATH (#5612).
 *
 * `verifyNominatorForOfficer` in `src/lib/nominator-verification.ts` refuses
 * with the member's full name and the reasons they cannot nominate. The public
 * application form must never reach it: it uses `verifyNominatorsForApplicant`,
 * which gives one sentence for every refusal.
 *
 * `requireAdmin` returns a plain session, not a value only an officer path can
 * hold, so the compiler cannot keep a public caller out without changing the
 * shared admin guard. This census pins the chain instead, from the officer
 * wording to the access check:
 *
 * - the module is imported only by `src/lib/nomination.ts`;
 * - `verifyNominatorForOfficer` is called there exactly once, inside
 *   `replaceMemberApplicationNominator`;
 * - `replaceMemberApplicationNominator` is imported only by the admin replace
 *   route, which checks membership edit access with `requireAdmin`.
 *
 * A new importer or caller fails here by name. Production source only: tests
 * may import these functions to exercise them. Disk-scanning: run by name.
 */
const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");

const VERIFICATION_MODULE = "src/lib/nominator-verification.ts";
const NOMINATION_MODULE = "src/lib/nomination.ts";
const REPLACE_ROUTE = "src/app/api/admin/member-applications/[id]/nominators/[slot]/replace/route.ts";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "__tests__") continue;
      walk(full, out);
    } else if (/\.[cm]?[jt]sx?$/.test(name) && !/\.test\.[cm]?[jt]sx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function relative(file: string) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

/** Every production source file under `src/`, comments removed. */
function productionSources(): Map<string, string> {
  return new Map(
    walk(SRC).map((file) => [relative(file), stripComments(readFileSync(file, "utf8"))]),
  );
}

/** A module specifier naming `module` (alias or relative, any import or export form). */
function importsModule(source: string, moduleBaseName: string) {
  const specifier = new RegExp(`["'\`](?:@/lib/|\\./|(?:\\.\\./)+lib/)${moduleBaseName}["'\`]`);
  return specifier.test(source);
}

/** The exported function each call of `name(` sits in, by the nearest declaration above it. */
function enclosingFunctionsOfCalls(source: string, name: string) {
  const declarations = [...source.matchAll(/(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+(\w+)/g)];
  return [...source.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))]
    .filter((call) => !/function\s+$/.test(source.slice(Math.max(0, (call.index ?? 0) - 20), call.index)))
    .map((call) => {
      const above = declarations.filter((declaration) => (declaration.index ?? 0) < (call.index ?? 0));
      return above.at(-1)?.[1] ?? "(top level)";
    });
}

describe("nominator officer wording census (#5612)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const sources = productionSources();

  it("scanned the real tree, so a clean report means something", () => {
    expect(sources.size).toBeGreaterThan(1000);
    expect(sources.get(VERIFICATION_MODULE)).toContain("export async function verifyNominatorForOfficer");
    expect(sources.get(REPLACE_ROUTE)).toBeDefined();
  });

  it("MUTATION: only nomination.ts imports the nominator verification module", () => {
    const importers = [...sources]
      .filter(([, source]) => importsModule(source, "nominator-verification"))
      .map(([file]) => file);
    expect(
      importers,
      "The officer refusal names the member and the reason. Route a new caller " +
        "through verifyNominatorsForApplicant, or, for an officer path behind an " +
        "access check, add it here deliberately.",
    ).toEqual([NOMINATION_MODULE]);
  });

  it("MUTATION: verifyNominatorForOfficer is named only by its module and nomination.ts", () => {
    const namers = [...sources]
      .filter(([, source]) => /\bverifyNominatorForOfficer\b/.test(source))
      .map(([file]) => file)
      .sort();
    expect(namers).toEqual([NOMINATION_MODULE, VERIFICATION_MODULE].sort());
  });

  it("MUTATION: nomination.ts calls it once, inside replaceMemberApplicationNominator", () => {
    const source = sources.get(NOMINATION_MODULE) ?? "";
    expect(enclosingFunctionsOfCalls(source, "verifyNominatorForOfficer")).toEqual([
      "replaceMemberApplicationNominator",
    ]);
  });

  it("MUTATION: replaceMemberApplicationNominator is reached only from the admin replace route, behind membership edit", () => {
    const importers = [...sources]
      .filter(([file, source]) => file !== NOMINATION_MODULE && /\breplaceMemberApplicationNominator\b/.test(source))
      .map(([file]) => file);
    expect(importers).toEqual([REPLACE_ROUTE]);

    const route = sources.get(REPLACE_ROUTE) ?? "";
    expect(route).toMatch(
      /requireAdmin\(\{\s*permission:\s*\{\s*area:\s*"membership",\s*level:\s*"edit"\s*\}/,
    );
  });
});

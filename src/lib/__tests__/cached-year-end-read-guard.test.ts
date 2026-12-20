import fs from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

import {
  CACHED_YEAR_END_READERS,
  MANDATORY_SRC_RESTRICTIONS,
  SRC_RESTRICTION_EXEMPTIONS,
  SSOT_GUARD_ARMS,
} from "../../../eslint.config.mjs";
import {
  auditEnforcedGuardCoverage,
  auditResolvedGuardCoverage,
} from "./support/eslint-guard-coverage";

/**
 * #5604 (`INV-SSOT-003`) — production code may not READ the financial year-end
 * process cache.
 *
 * `getFinancialYearEndMonth()` answers with the month this process last
 * resolved, and March on a process that has resolved nothing. A cron or worker
 * that reached a season derivation through it before resolving the year-end
 * dated a June club's season from April. Every season start, end and liability
 * now takes the resolved month as an argument, and lint bans the call.
 *
 * TWO INSTRUMENTS, as for the other `INV-SSOT-003` arms. The lint arm sees the
 * names it is given: bare, dotted and literal computed calls. The census below
 * parses the tree and follows the hops the arm has no symbol table for — an
 * import alias and a named re-export — and pins the ONE exception, the admin
 * layout's bounded wait, by file, function and count.
 */

const ROOT = path.resolve(__dirname, "../../..");
const PREFIX = "#5604";
const EXCEPTION_FILE = "src/lib/financial-year-server.ts";
const EXCEPTION_FUNCTION = "clubFinancialYearEndMonthForLayout";
/** Its timeout branch and its rejection branch; a third read is a new reader. */
const EXCEPTION_READS = 2;
/** The one production caller of the exception: the admin layout. */
const LAYOUT_FILE = "src/app/(admin)/layout.tsx";
/** The cache variable, and the only functions that may touch it. */
const CACHE_FILE = "src/lib/financial-year.ts";
const CACHE_VARIABLE = "cachedYearEndMonth";
const CACHE_ACCESSORS = [
  "getFinancialYearEndMonth",
  "setFinancialYearEndMonth",
  "__setFinancialYearEndMonthForTesting",
] as const;

const VIOLATION = `
import { getFinancialYearEndMonth } from "@/lib/financial-year";
export function seasonStart(): number {
  return getFinancialYearEndMonth() + 1;
}
`;

let eslint: ESLint;

beforeAll(async () => {
  eslint = new ESLint({ cwd: ROOT, warnIgnored: false });
  // The first `lintText` pays for config resolution and parser load.
  await eslint.lintText("export const warm = 1;\n", {
    filePath: path.join(ROOT, "src/lib/warmup.ts"),
  });
}, 120_000);

async function messagesFor(code: string, file: string): Promise<string[]> {
  const results = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return results
    .flatMap((result) => result.messages)
    .filter(
      (message) =>
        (message.ruleId === "no-restricted-syntax" || message.ruleId === "ssot/no-cached-year-end") &&
        (message.message ?? "").startsWith(PREFIX),
    )
    .map((message) => message.message ?? "");
}

describe("the lint arm bans every direct call to a cached reader", () => {
  type Restriction = { selector: string; message: string };

  it("names both readers, so the arm is not vacuous", () => {
    expect([...CACHED_YEAR_END_READERS].sort()).toEqual([
      "getFinancialYearEndMonth",
      "getSeasonStartMonth",
    ]);
    expect(SSOT_GUARD_ARMS.cachedYearEndRead).toHaveLength(3);
  });

  it("sits in the mandatory set, and no block lifts it", () => {
    const mandatory = new Set(
      (MANDATORY_SRC_RESTRICTIONS as Restriction[]).map((r) => r.selector),
    );
    expect(
      SSOT_GUARD_ARMS.cachedYearEndRead.filter((selector) => !mandatory.has(selector)),
    ).toEqual([]);
    const lifting = SRC_RESTRICTION_EXEMPTIONS.filter((exemption) =>
      (exemption.omits as Restriction[]).some((restriction) =>
        SSOT_GUARD_ARMS.cachedYearEndRead.includes(restriction.selector),
      ),
    ).map((exemption) => JSON.stringify(exemption.files));
    expect(
      lifting,
      "A block lifts the #5604 arm. Only the layout fallback initializer is exempt.",
    ).toEqual([]);
  });

  it("resolves at every production path on the shared roster", async () => {
    const problems = await auditResolvedGuardCoverage({
      eslint,
      repoRoot: ROOT,
      requiredSelectorsFor: () => SSOT_GUARD_ARMS.cachedYearEndRead,
    });
    expect(problems).toEqual([]);
  }, 120_000);

  it("reports a new direct call at every production path", async () => {
    const problems = await auditEnforcedGuardCoverage({
      eslint,
      repoRoot: ROOT,
      violatingCode: VIOLATION,
      messagePrefix: PREFIX,
    });
    expect(problems).toEqual([]);
  }, 120_000);

  it("also reaches JavaScript and explicitly named module formats", async () => {
    for (const file of ["scripts/job.mjs", "scripts/job.cjs", "src/lib/x.js", "src/app/x.jsx", "prisma/seed.cts", "scripts/job.mts"]) {
      expect(await messagesFor("getFinancialYearEndMonth();", file), file).toHaveLength(1);
    }
  });

  it("reports each callee spelling, for both names", async () => {
    for (const name of CACHED_YEAR_END_READERS) {
      for (const code of [
        `import { ${name} } from "@/lib/financial-year";\nexport const m = ${name}();\n`,
        `import * as fy from "@/lib/financial-year";\nexport const m = fy.${name}();\n`,
        `import * as fy from "@/lib/financial-year";\nexport const m = fy["${name}"]();\n`,
      ]) {
        expect(await messagesFor(code, "src/lib/x.ts"), code).toHaveLength(1);
      }
    }
  }, 120_000);

  it("leaves the explicit derivations and tests alone", async () => {
    const explicit =
      'import { seasonStartMonthOf } from "@/lib/financial-year";\n' +
      "export const m = (yearEndMonth: number) => seasonStartMonthOf(yearEndMonth);\n";
    expect(await messagesFor(explicit, "src/lib/x.ts")).toEqual([]);
    // Tests seed and restore the cache on purpose.
    expect(await messagesFor(VIOLATION, "src/lib/__tests__/x.test.ts")).toEqual([]);
  }, 120_000);
});

/** One read of a cached reader, in any spelling the census follows. */
type CachedRead = { file: string; line: number; enclosing: string | null; text: string };

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") walk(full, out);
    } else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !/\.(test|spec)\.[^.]+$/.test(entry.name)) {
      out.push(path.relative(ROOT, full).replaceAll("\\", "/"));
    }
  }
  return out;
}

/** The name of the innermost named function around `node`, if any. */
function enclosingFunction(node: ts.Node): string | null {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) {
      return at.name.getText();
    }
    if (
      (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
      ts.isVariableDeclaration(at.parent) &&
      ts.isIdentifier(at.parent.name)
    ) {
      return at.parent.name.text;
    }
  }
  return null;
}

/**
 * Every use of a cached reader in `code`: a call, a reference taken to call
 * later, or an export that hands it on.
 *
 * BROADER THAN THE ARM, the safe direction for a second instrument
 * (`INV-SSOT-004`). A named import alias maps back to the reader it renames, the
 * hop the lint arm cannot follow; a dotted or literal computed access is matched
 * on its property, as the arm's selectors are; and a re-export, from a module or
 * of a local binding, hands the reader on under a name lint cannot see. Only the
 * import itself and the reader's own declaration are not uses.
 */
function cachedReads(
  code: string,
  file: string,
  names: readonly string[] = CACHED_YEAR_END_READERS,
): CachedRead[] {
  const source = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
  );
  const local = new Map<string, string>(names.map((name) => [name, name]));
  const found: CachedRead[] = [];
  const record = (node: ts.Node) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({
      file,
      line: line + 1,
      enclosing: enclosingFunction(node),
      text: node.getText(source).replace(/\s+/g, " ").slice(0, 120),
    });
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || ts.isNamespaceImport(bindings)) continue;
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (names.includes(imported)) local.set(element.name.text, imported);
      }
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportSpecifier(node)) {
      const exported = (node.propertyName ?? node.name).text;
      if (names.includes(exported) || local.has(exported)) record(node);
      return;
    }
    if (ts.isPropertyAccessExpression(node) && names.includes(node.name.text)) {
      record(node);
      return;
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      names.includes(node.argumentExpression.text)
    ) {
      record(node);
      return;
    }
    if (ts.isIdentifier(node) && local.has(node.text)) {
      const declaresIt =
        (ts.isFunctionDeclaration(node.parent) || ts.isVariableDeclaration(node.parent)) &&
        node.parent.name === node;
      const callee = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (!declaresIt) record(callee ? node.parent : node);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

describe("the census follows what the arm cannot", () => {
  const scan = (code: string) => cachedReads(code, "src/lib/x.ts");

  it("counts aliases, namespaces, computed calls, references and re-exports", () => {
    for (const code of [
      'import { getFinancialYearEndMonth as ym } from "@/lib/financial-year";\nexport const m = ym();',
      'import * as fy from "@/lib/financial-year";\nexport const m = fy.getSeasonStartMonth();',
      'import * as fy from "@/lib/financial-year";\nexport const m = fy["getFinancialYearEndMonth"]();',
      'import { getFinancialYearEndMonth } from "@/lib/financial-year";\nexport const f = getFinancialYearEndMonth;',
      'export { getFinancialYearEndMonth as yearEnd } from "@/lib/financial-year";',
      'import { getFinancialYearEndMonth } from "@/lib/financial-year";\nexport { getFinancialYearEndMonth as ym };',
    ]) {
      expect(scan(code), code).toHaveLength(1);
    }
  });

  it("does not count the import, the declaration, a near name or prose", () => {
    for (const code of [
      'import { getFinancialYearEndMonth } from "@/lib/financial-year";\nexport const m = 6;',
      "export function getFinancialYearEndMonth(): number { return 3; }",
      "export const m = getFinancialYearEndMonthFor(6);",
      "/** It used to call `getFinancialYearEndMonth()`. */\nexport const m = 6;",
    ]) {
      expect(scan(code), code).toEqual([]);
    }
  });
});

describe("the census: only the admin layout's bounded wait reads the cache", () => {
  let reads: CachedRead[] = [];

  beforeAll(() => {
    reads = ["src", "scripts", "prisma"]
      .flatMap((root) => walk(path.join(ROOT, root)))
      .flatMap((file) => cachedReads(fs.readFileSync(path.join(ROOT, file), "utf8"), file));
  }, 120_000);

  it("finds no other production read, under any alias", () => {
    const offenders = reads.filter(
      (read) => !(read.file === EXCEPTION_FILE && read.enclosing === EXCEPTION_FUNCTION),
    );
    expect(
      offenders,
      "Production code reads the financial year-end process cache (#5604), which " +
        "is March on any process that has not resolved the year-end. Resolve the " +
        "month (`clubFinancialYearEndMonth()` in a request, " +
        "`refreshFinancialYearConfig()` once per run outside one, never inside a " +
        "transaction) and pass it.\n" +
        offenders.map((o) => `${o.file}:${o.line}  ${o.text}`).join("\n"),
    ).toEqual([]);
  });

  it("pins the layout exception to its two fallback branches", () => {
    const exception = reads.filter(
      (read) => read.file === EXCEPTION_FILE && read.enclosing === EXCEPTION_FUNCTION,
    );
    expect(
      exception,
      `${EXCEPTION_FUNCTION} reads the cache on its timeout and rejection branches ` +
        "only. A different count means a reader was added or the exception moved.",
    ).toHaveLength(EXCEPTION_READS);
  });
});

describe("the census: the exception's reach and the cache's own module", () => {
  const production = () =>
    ["src", "scripts", "prisma"].flatMap((root) => walk(path.join(ROOT, root)));

  it("only the admin layout calls the bounded layout wait", () => {
    const uses = production().flatMap((file) =>
      cachedReads(fs.readFileSync(path.join(ROOT, file), "utf8"), file, [EXCEPTION_FUNCTION]),
    );
    expect(
      uses.filter((use) => use.file !== LAYOUT_FILE),
      `${EXCEPTION_FUNCTION} may draw one admin page from a stale month, so it ` +
        "is for the admin layout alone; a route or job deciding money resolves " +
        "the month with `clubFinancialYearEndMonth()` and waits for it.",
    ).toEqual([]);
    // NOT VACUOUS: the layout really does call it.
    expect(uses.filter((use) => use.file === LAYOUT_FILE).length).toBeGreaterThan(0);
  }, 120_000);

  it("touches the cache variable only in its declaration and three accessors", () => {
    const uses = cachedReads(
      fs.readFileSync(path.join(ROOT, CACHE_FILE), "utf8"),
      CACHE_FILE,
      [CACHE_VARIABLE],
    );
    const outside = uses.filter(
      (use) => !(CACHE_ACCESSORS as readonly string[]).includes(use.enclosing ?? ""),
    );
    expect(
      outside,
      `${CACHE_VARIABLE} is the process cache (#5604). Only its declaration and ` +
        `${CACHE_ACCESSORS.join(", ")} may touch it; anything else reading it is a ` +
        "new cached reader the lint arm does not know by name.",
    ).toEqual([]);
    // Every accessor still touches it, so the list cannot go stale unnoticed.
    expect(new Set(uses.map((use) => use.enclosing))).toEqual(new Set(CACHE_ACCESSORS));
    // And no other module can see it.
    const elsewhere = production().filter(
      (file) =>
        file !== CACHE_FILE &&
        cachedReads(fs.readFileSync(path.join(ROOT, file), "utf8"), file, [CACHE_VARIABLE]).length > 0,
    );
    expect(elsewhere).toEqual([]);
  }, 120_000);
});

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { singleFileProgram } from "./single-file-program";

const ROOT = process.cwd();
const HELPER = "src/lib/__tests__/support/single-file-program.ts";
const THIS_TEST = "src/lib/__tests__/support/single-file-program.test.ts";
const SOURCE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/;
const SKIPPED_DIRS = new Set(["node_modules", "generated", ".next"]);

/** The declaration the identifier `name` at its `nth` occurrence in `text` resolves to. */
function declarationOf(fileName: string, text: string, name: string, nth: number): ts.Node | undefined {
  const { source, checker } = singleFileProgram(fileName, text);
  const uses: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) uses.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return checker.getSymbolAtLocation(uses[nth]!)?.declarations?.[0];
}

/** Every source file under `src/` and `scripts/`, tests included, repo-relative. */
function sourceFiles(): string[] {
  const walk = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : walk(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });
  return [...walk("src"), ...walk("scripts")];
}

describe("singleFileProgram (INV-SSOT-001)", () => {
  it("binds an import and a local to their declarations in the one file", () => {
    const text = [
      'import { noCrlf } from "@/lib/zod-helpers";',
      "const limit = 3;",
      "export const ok = (v: string) => noCrlf(v) && v.length < limit;",
    ].join("\n");
    expect(declarationOf("schema.ts", text, "noCrlf", 1)?.kind).toBe(ts.SyntaxKind.ImportSpecifier);
    expect(declarationOf("schema.ts", text, "limit", 1)?.kind).toBe(ts.SyntaxKind.VariableDeclaration);
  });

  it("tells a shadowing local from the module-level name", () => {
    const text = "const limit = 3;\nfunction f(limit: number) { return limit; }\nexport const g = () => limit;";
    expect(declarationOf("scope.ts", text, "limit", 2)?.kind).toBe(ts.SyntaxKind.Parameter);
    expect(declarationOf("scope.ts", text, "limit", 3)?.kind).toBe(ts.SyntaxKind.VariableDeclaration);
  });

  it("parses JSX in a .tsx name and binds a .js one", () => {
    const { source } = singleFileProgram("view.tsx", "export const V = () => <div />;");
    let jsx = false;
    const visit = (node: ts.Node): void => {
      jsx ||= ts.isJsxSelfClosingElement(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(jsx, "a .tsx name parses as TSX").toBe(true);
    expect(declarationOf("legacy.mjs", 'import { a } from "./a.mjs";\nexport const b = a;', "a", 1)?.kind)
      .toBe(ts.SyntaxKind.ImportSpecifier);
  });

  it("refuses a file name the program would not load, rather than binding nothing", () => {
    expect(() => singleFileProgram("./schema.ts", "const a = 1;")).toThrow(/not a normalised file name/);
    expect(() => singleFileProgram("src\\schema.ts", "const a = 1;")).toThrow(/not a normalised file name/);
  });

  // A text match on the option name, not a reading of the code. It catches any
  // other source file under `src/` or `scripts/` that holds the word
  // `noResolve`, which every hand-built copy of this program did. It also
  // reports a file that only mentions the word in a comment or a string; none
  // does today. One that must mention it is exempted the way `HELPER` and
  // `THIS_TEST` are: a named path constant with a comment giving the reason,
  // left out by the filter below. It does not catch a single-file program built
  // without the option (`noLib` and a custom host alone, say): that is the same
  // kind of program, and this text match cannot see it.
  it("finds the word noResolve in no file but the helper and this test", () => {
    const offenders = sourceFiles()
      .filter((file) => file !== HELPER && file !== THIS_TEST)
      .filter((file) => readFileSync(join(ROOT, file), "utf8").includes("noResolve"));
    expect(
      offenders.map((file) => `noResolve in ${file}: build it with singleFileProgram (${HELPER}), INV-SSOT-001`),
    ).toEqual([]);
  }, CENSUS_TIMEOUT_MS);
});

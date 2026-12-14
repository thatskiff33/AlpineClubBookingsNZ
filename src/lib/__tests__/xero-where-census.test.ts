/**
 * `INV-SSOT-001`: a value searched for exactly in a Xero `where` clause is
 * built by `xeroWhereEquals` (`xero-where.ts`), the one rule that refuses a
 * value able to end the quoted literal or to be stored differently. This
 * census reads every production file under `src/lib/` and fails on a quoted
 * equality clause (`Field=="…"`) written by hand: as a string, a template, or
 * a concatenation.
 *
 * The inventory below lists the clauses that are not exact-value lookups and
 * stay as they are: a fixed type or status, a typed enum, a Guid. Each entry
 * is one occurrence, so a second copy in the same file fails too.
 *
 * The scan reads string and template nodes from the TypeScript syntax tree,
 * so a comment, a JavaScript `===` comparison and a date bound (`Date >=
 * DateTime(…)`) are never clauses. It flags the shape wherever it sits in the
 * text, after a bracket or a connector in either case included: a string that
 * only quotes a clause in a sentence is flagged too, and is listed in the
 * inventory with its reason rather than taught to the scan.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { productionSourceFiles } from "@/lib/__tests__/support/prisma-delegate-read-scan";
import { xeroWhereEquals } from "@/lib/xero-where";
import { AST_CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/** One entry per occurrence: the file, and the clause text as the scan reads it. */
const INVENTORY: ReadonlyArray<readonly [path: string, clause: string]> = [
  // The builder itself.
  ["src/lib/xero-where.ts", '${field}=="${value}"'],
  // Not exact-value lookups: a fixed or typed constant, or a Guid.
  ["src/lib/xero-membership-sync.ts", 'Type=="ACCREC"'],
  ["src/lib/finance-sync-xero-datasets/invoice-helpers.ts", 'Type=="${invoiceType}"'],
  ["src/lib/xero-deleted-payment-link-backfill.ts", 'Status=="DELETED"'],
  ["src/lib/xero-cash-credits.ts", 'Status=="AUTHORISED"'],
  ["src/lib/xero-sync-now.ts", 'Contact.ContactID==Guid("${contactId}")'],
];

/**
 * `Field=="`, `Field==Guid("` or `Field==${…}`, where the field is a name or
 * an interpolation, anywhere in the text. An interpolated right side is a
 * clause whose quotes come from elsewhere (`JSON.stringify`, a quote held in a
 * variable), so it is flagged as well.
 */
const QUOTED_EQUALITY = /(?:[\w.]+|\$\{[^}]+\})\s*==\s*(?:"|Guid\("|\$\{)/;

interface Clause { clause: string; line: number }

/** Every hand-built quoted equality clause in `source`, with an interpolated expression shown as `${…}`. */
function quotedEqualityClauses(source: string, path: string): Clause[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const hits: Clause[] = [];
  const isConcatenation = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  /** The text a string, template or concatenation builds; anything else is an interpolation. */
  function built(node: ts.Expression): string {
    if (ts.isParenthesizedExpression(node)) return built(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span) => "${" + span.expression.getText(file) + "}" + span.literal.text).join("");
    }
    if (isConcatenation(node)) return built(node.left) + built(node.right);
    return "${" + node.getText(file) + "}";
  }
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isConcatenation(node)) {
      const clause = built(node);
      if (QUOTED_EQUALITY.test(clause)) {
        hits.push({ clause, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits;
}

it("reads a hand-built clause out of a string, a template and a concatenation, and nothing else", () => {
  // The builder's own output is the control: the scan must see exactly what the app sends.
  const control = xeroWhereEquals("Reference", "sample");
  const source = [
    `const literal = ${JSON.stringify(control)};`,
    'const template = `Reference==\\"${sample}\\"`;',
    `const joined = 'CreditNoteNumber' + '==' + '"' + sample + '"';`,
    'const compound = `Date >= DateTime(2026,7,1) AND Reference=="${sample}"`;',
    'const bracketed = `(Status=="AUTHORISED" or Reference == "${sample}")`;',
    "const stringified = `Reference==${JSON.stringify(sample)}`;",
    "const quoted = 'Reference==' + quote + sample + quote;",
    '// Reference=="a comment"',
    'const compared = reference === "value" || reference == "value";',
    "const bound = `Date >= DateTime(${year},${month},1)`;",
    "const unequal = `Status!=\"DELETED\"`;",
  ].join("\n");
  expect(quotedEqualityClauses(source, "probe.ts")).toEqual([
    { clause: control, line: 1 },
    { clause: 'Reference=="${sample}"', line: 2 },
    { clause: 'CreditNoteNumber=="${sample}"', line: 3 },
    { clause: 'Date >= DateTime(2026,7,1) AND Reference=="${sample}"', line: 4 },
    { clause: '(Status=="AUTHORISED" or Reference == "${sample}")', line: 5 },
    { clause: "Reference==${JSON.stringify(sample)}", line: 6 },
    { clause: "Reference==${quote}${sample}${quote}", line: 7 },
  ]);
});

it("builds every exact-value Xero filter in src/lib with xeroWhereEquals (INV-SSOT-001)", () => {
  const unused = INVENTORY.map(([path, clause]) => ({ path, clause }));
  const handBuilt: string[] = [];
  const repoRoot = process.cwd();
  for (const path of productionSourceFiles(repoRoot).filter((file) => file.startsWith("src/lib/"))) {
    for (const { clause, line } of quotedEqualityClauses(readFileSync(resolve(repoRoot, path), "utf8"), path)) {
      const entry = unused.findIndex((candidate) => candidate.path === path && candidate.clause === clause);
      if (entry === -1) handBuilt.push(`${path}:${line}: INV-SSOT-001: build this filter with xeroWhereEquals (src/lib/xero-where.ts), not by hand: ${clause}`);
      else unused.splice(entry, 1);
    }
  }
  // `unused` names an inventory entry whose clause is gone: remove the entry with it.
  expect({ handBuilt, unused }).toEqual({ handBuilt: [], unused: [] });
}, AST_CENSUS_TIMEOUT_MS);

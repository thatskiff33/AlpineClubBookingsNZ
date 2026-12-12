import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { productionSourceFiles } from "@/lib/__tests__/support/prisma-delegate-read-scan";
import { xeroWhereEquals } from "@/lib/xero-where";
import { AST_CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const inventory = [
  ['src/lib/xero-where.ts', '${field}=="${value}"'],
  ['src/lib/xero-membership-sync.ts', 'Type=="ACCREC"'],
  ['src/lib/finance-sync-xero-datasets/invoice-helpers.ts', 'Type=="${invoiceType}"'],
  ['src/lib/xero-deleted-payment-link-backfill.ts', 'Status=="DELETED"'],
  ['src/lib/xero-cash-credits.ts', 'Status=="AUTHORISED"'],
  ['src/lib/xero-sync-now.ts', 'Contact.ContactID==Guid("${contactId}")'],
] as const;

function whereConstructions(source: string, path: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const hits: { clause: string; line: number }[] = [];
  function cooked(node: ts.Expression): string {
    if (ts.isParenthesizedExpression(node)) return cooked(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(
      (span) => '${' + span.expression.getText(file) + '}' + span.literal.text,
    ).join('');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return cooked(node.left) + cooked(node.right);
    }
    return '${' + node.getText(file) + '}';
  }
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      const clause = cooked(node);
      if (/^(?:[\w.]+|\$\{\w+\})\s*==\s*(?:"|Guid\(")/.test(clause)) {
        hits.push({ clause, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits;
}

it('recognises quoted equality in cooked strings, templates and concatenations', () => {
  const control = xeroWhereEquals('Reference', 'sample');
  const source = [
    `const literal = ${JSON.stringify(control)};`,
    'const template = `Reference==\\"${sample}\\"`;',
    `const joined = 'Reference' + '==' + '"' + sample + '"';`,
    '// Reference=="comment"', 'const equal = Reference === "value";',
    `const text = 'a value containing Reference=="not a filter"';`,
  ].join('\n');
  expect(whereConstructions(source, 'probe.ts')).toEqual([
    { clause: control, line: 1 }, { clause: 'Reference=="${sample}"', line: 2 },
    { clause: 'Reference=="${sample}"', line: 3 },
  ]);
});

it('keeps Xero equality filters in the exact-match builder or the counted inventory', () => {
  const remaining = inventory.map(([path, clause]) => ({ path, clause }));
  const problems: string[] = [];
  const repoRoot = process.cwd();
  for (const path of productionSourceFiles(repoRoot).filter((file) => file.startsWith('src/lib/'))) {
    for (const { clause, line } of whereConstructions(readFileSync(resolve(repoRoot, path), 'utf8'), path)) {
      const match = remaining.findIndex((entry) => entry.path === path && entry.clause === clause);
      if (match === -1) problems.push(`${path}:${line}: INV-SSOT-001: ${clause}`);
      else remaining.splice(match, 1);
    }
  }
  expect({ problems, remaining }).toEqual({ problems: [], remaining: [] });
}, AST_CENSUS_TIMEOUT_MS);

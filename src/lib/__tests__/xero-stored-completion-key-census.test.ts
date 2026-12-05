import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import { sanitizeForJson } from "@/lib/xero-sync";
import { AST_CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// `xero-sync` is imported for `sanitizeForJson` alone, the real one; nothing here touches the database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

/**
 * NO STORED XERO COMPLETION PAYLOAD CARRIES A KEY THE REDACTOR BLANKS BY NAME
 * (#5718, `INV-INT-026`).
 *
 * `completeXeroSyncOperation` stores `responsePayload` through
 * `sanitizeForJson`, which replaces the value of every key whose NAME matches a
 * redaction rule ("email", "charge", "phone", ...) with `[REDACTED]`, whatever
 * the value: `true`, `false` and `null` included. A key so named is stored as
 * nothing. #4919, #5420 and #5718 each found outcome keys lost that way, one
 * set of writers at a time. This census reads every `responsePayload` written
 * in `src/lib` and asks the real `sanitizeForJson` about each key it names, so
 * the next one fails here instead of in a stored row.
 *
 * Never fix a failure by weakening the redactor (`INV-INT-026`): rename the
 * key, drop it, or, if the redaction is the point, list it below with why.
 *
 * WHAT IS READ. Every `responsePayload` property in production `src/lib`
 * source, and from it, recursively: object literal keys (nested ones too, since
 * the redactor walks the whole value), spreads, both arms of a conditional or
 * a `??`/`||`, local variables by name, and the returned object of a function
 * declared anywhere in `src/lib` that is called there. A payload built from a
 * provider response or a parameter carries no key this source spells, and is
 * not read. Reads source from disk, so `test:related` cannot select it: run it
 * with `pnpm run test:named`.
 */

/** Each remaining key the redactor blanks, keyed `file: key`, with why it stays. */
const REDACTED_ON_PURPOSE: Record<string, string> = {
  "src/lib/xero-booking-invoice-outcome.ts: invoiceEmailError":
    "#5420: the fault marker a release before #5420 reads, so it keeps refusing a payment repair; that code only ever saw it redacted",
  "src/lib/xero-membership-sync.ts: chargeVoidedId":
    "pre-existing (#2147), outside #5718: a local subscription charge id that nothing reads back, blanked by the `charge` rule",
};

/** Calls that wrap a payload without renaming it: what they are given is what is stored. */
const PASS_THROUGH = new Set(["sanitizeForJson", "redactSensitiveRecord"]);

type FunctionIndex = ReadonlyMap<string, readonly ts.Node[]>;

interface SourceFile {
  file: string;
  source: ts.SourceFile;
}

function parse(file: string, text: string): SourceFile {
  return {
    file,
    source: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS),
  };
}

/** Every function declared by name, by that name: `function f`, `const f = () =>`, and methods. */
function indexFunctions(files: readonly SourceFile[]): FunctionIndex {
  const index = new Map<string, ts.Node[]>();
  const add = (name: string, node: ts.Node) => index.set(name, [...(index.get(name) ?? []), node]);
  for (const { source } of files) {
    const visit = (node: ts.Node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
        add(node.name.text, node);
      } else if (
        ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        add(node.name.text, node.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return index;
}

/** What a function returns: an arrow's expression body, else each `return` not inside a nested function. */
function returnedExpressions(fn: ts.Node): ts.Expression[] {
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [fn.body];
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** The initializers of every variable named `name` in the file holding `from`. */
function variablesNamed(from: ts.Node, name: string): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found.push(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(from.getSourceFile());
  return found;
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
  return null;
}

/** Each key this source spells into the stored payload `expression`, with the file that spells it. */
function storedKeys(expression: ts.Expression, functions: FunctionIndex): Array<{ file: string; key: string }> {
  const keys: Array<{ file: string; key: string }> = [];
  const seen = new Set<ts.Node>();
  const visit = (node: ts.Expression) => {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) || ts.isAwaitExpression(node)
    ) {
      visit(node.expression);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          visit(property.expression);
          continue;
        }
        const key = property.name ? propertyName(property.name) : null;
        if (key !== null) keys.push({ file: node.getSourceFile().fileName, key });
        if (ts.isPropertyAssignment(property)) visit(property.initializer);
        if (ts.isShorthandPropertyAssignment(property)) visit(property.name);
      }
    } else if (ts.isConditionalExpression(node)) {
      visit(node.whenTrue);
      visit(node.whenFalse);
    } else if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)
    ) {
      visit(node.left);
      visit(node.right);
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) visit(ts.isSpreadElement(element) ? element.expression : element);
    } else if (ts.isIdentifier(node)) {
      for (const initializer of variablesNamed(node, node.text)) visit(initializer);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (PASS_THROUGH.has(callee)) {
        for (const argument of node.arguments) visit(argument);
      } else {
        for (const fn of functions.get(callee) ?? []) for (const returned of returnedExpressions(fn)) visit(returned);
      }
    }
  };
  visit(expression);
  return keys;
}

/** Every `responsePayload` value written in these files. */
function storedPayloads(files: readonly SourceFile[]): ts.Expression[] {
  const payloads: ts.Expression[] = [];
  for (const { source } of files) {
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && propertyName(node.name) === "responsePayload") payloads.push(node.initializer);
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === "responsePayload") payloads.push(node.name);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return payloads;
}

/** True when the real stored-payload sanitiser blanks `key` by its name alone. */
function redactedByName(key: string): boolean {
  const stored = sanitizeForJson({ [key]: true }) as Record<string, unknown>;
  return stored[key] === REDACTED_SECRET;
}

function redactedKeys(files: readonly SourceFile[]): string[] {
  const functions = indexFunctions(files);
  const found = storedPayloads(files).flatMap((payload) => storedKeys(payload, functions));
  return [...new Set(found.filter(({ key }) => redactedByName(key)).map(({ file, key }) => `${file}: ${key}`))].sort();
}

function productionLibSources(): SourceFile[] {
  return readdirSync("src/lib", { recursive: true, encoding: "utf8" })
    .map((file) => `src/lib/${file.replaceAll(path.sep, "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.includes("/__tests__/") && !/\.(test|spec)\./.test(file))
    .map((file) => parse(file, readFileSync(file, "utf8")));
}

describe("the outcome keys #5718 renamed", () => {
  // What each held, as its writer wrote it. None holds an address: a flag, a
  // provider response body, an error's message text. A value shaped like an
  // address is still redacted by its shape under any key.
  it.each([
    ["invoiceEmailSuppressed", true, "invoiceSendSkipped"],
    ["abandonedBeforeInvoiceEmail", true, "abandonedBeforeInvoiceSend"],
    ["email", { sent: true }, "invoiceSendResponse"],
    ["emailError", "Xero 500: the email failed", "invoiceSendError"],
  ])("`%s` was stored as [REDACTED]; its new spelling keeps the value", (oldKey, value, newKey) => {
    expect(sanitizeForJson({ [oldKey]: value })).toEqual({ [oldKey]: REDACTED_SECRET });
    expect(sanitizeForJson({ [newKey]: value })).toEqual({ [newKey]: value });
  });
});

describe("the census scanner", () => {
  const scan = (code: string) => redactedKeys([parse("fixture.ts", code)]);

  it("MUTATION: finds a redacted key nested, spread, behind a variable, a helper, a conditional or the sanitiser", () => {
    expect(scan(`
      function helperPayload() { return { invoiceEmailSuppressed: true }; }
      const arrowPayload = () => ({ memberPhone: null });
      async function run(ok: boolean) {
        const local = { chargeVoidedId: "c1" };
        await completeXeroSyncOperation(claim, {
          responsePayload: {
            nested: { emailError: "x" },
            ...helperPayload(),
            ...(ok ? arrowPayload() : { fallbackEmail: null }),
            ...local,
          },
        });
        await prisma.xeroSyncOperation.updateMany({ data: { responsePayload: sanitizeForJson({ email: null }) } });
      }
    `)).toEqual([
      "fixture.ts: chargeVoidedId",
      "fixture.ts: email",
      "fixture.ts: emailError",
      "fixture.ts: fallbackEmail",
      "fixture.ts: invoiceEmailSuppressed",
      "fixture.ts: memberPhone",
    ]);
  });

  it("passes keys the redactor keeps, and a payload it cannot see into", () => {
    expect(scan(`
      await completeXeroSyncOperation(claim, {
        responsePayload: { invoiceSendSkipped: true, invoice: response.body, reason },
        requestPayload: { emailError: "a request payload is not a completion" },
      });
      const select = { responsePayload: true };
    `)).toEqual([]);
  });
});

describe("stored Xero completion payload keys (#5718, INV-INT-026)", () => {
  it("every key a responsePayload in src/lib spells survives storage, or is listed with its reason", () => {
    const files = productionLibSources();
    expect(files.map(({ file }) => file)).toContain("src/lib/xero-sync.ts");
    expect(redactedKeys(files)).toEqual(Object.keys(REDACTED_ON_PURPOSE).sort());
  }, AST_CENSUS_TIMEOUT_MS);
});

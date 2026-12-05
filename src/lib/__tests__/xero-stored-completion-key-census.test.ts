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
 * WHAT IS READ: keys spelled in `src/lib` source, not every key a row can
 * carry. From each `responsePayload` property in production `src/lib`, and
 * recursively: object literal keys (nested ones too, since the redactor walks
 * the whole value), spreads, both arms of a conditional or a `??`/`||`, a local
 * variable's value where it is declared and at each later `x = ...`, an
 * imported top-level `const` by name, a parameter's argument at every call to
 * its function by plain name (`handBackWaitingInvoiceRun(..., outcome)`), a
 * computed key whose constant holds a string (`[WAITING_OUTCOME_KEY]`), and the
 * returned object of a function declared in `src/lib` and called by plain name.
 *
 * WHAT IT CANNOT SEE: a payload built from a provider response or any value
 * whose keys this source does not spell; a method or `module.fn()` call, and a
 * function passed around as a value; a key added by mutation after the object
 * is built (`x.key = ...`, `Object.assign`); a computed key from anything but a
 * string constant; a destructured variable or parameter (`const { outcome } =
 * params`, `function finish({ outcome })`); a value read off an object's
 * property (`built.payload`, `...summary.stored`, `ns.CONST`). No writer uses
 * the last two today. Names are matched by text, not by scope, so a same-named
 * variable elsewhere in the file can add a key it does not store: that errs
 * toward a failure, never a miss. Reads source from disk, so `test:related`
 * cannot select it: run it with `pnpm run test:named`.
 */

/** Each remaining key the redactor blanks, keyed `file: key`, with why it stays. */
const REDACTED_ON_PURPOSE: Record<string, string> = {
  "src/lib/xero-booking-invoice-outcome.ts: invoiceEmailError":
    "#5420: the fault marker a release before #5420 reads, so it keeps refusing a payment repair; that code only ever saw it redacted",
  "src/lib/organisation-xero-contacts.ts: matchedContactName":
    "holds the matched Xero contact's display name, a person's name for a member contact; the redaction is the point (INV-PRIV-011)",
  "src/lib/xero-membership-sync.ts: chargeVoidedId":
    "pre-existing (#2147), outside #5718: a local subscription charge id that nothing reads back, blanked by the `charge` rule",
};

/** Calls that wrap a payload without renaming it: what they are given is what is stored. */
const PASS_THROUGH = new Set(["sanitizeForJson", "redactSensitiveRecord"]);

type FunctionIndex = ReadonlyMap<string, readonly ts.Node[]>;

/** What the scanner looks things up in across every file: functions, calls and variables, each by name. */
interface SourceIndex {
  functions: FunctionIndex;
  calls: ReadonlyMap<string, readonly ts.CallExpression[]>;
  variables: ReadonlyMap<string, readonly ts.VariableDeclaration[]>;
}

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

/**
 * Across every file, by name: each function declared (`function f`,
 * `const f = () =>`, methods), each call made to a plain name, and each
 * top-level `const` (the ones another file can import).
 */
function indexSources(files: readonly SourceFile[]): SourceIndex {
  const functions = new Map<string, ts.Node[]>();
  const calls = new Map<string, ts.CallExpression[]>();
  const variables = new Map<string, ts.VariableDeclaration[]>();
  const add = <T>(index: Map<string, T[]>, name: string, node: T) => index.set(name, [...(index.get(name) ?? []), node]);
  for (const { source } of files) {
    const visit = (node: ts.Node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
        add(functions, node.name.text, node);
      } else if (
        ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        add(functions, node.name.text, node.initializer);
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        add(calls, importedName(node.expression) ?? node.expression.text, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) add(variables, declaration.name.text, declaration);
      }
    }
  }
  return { functions, calls, variables };
}

/**
 * Every value `identifier` can hold, as far as this source shows: what its
 * variable is given in this file; if imported, what a top-level `const` of
 * the exported name is given in any file; and, if it is a
 * parameter, the argument in that place of each call to its function by name.
 */
function valuesOf(identifier: ts.Identifier, index: SourceIndex): ts.Expression[] {
  const values = variablesNamed(identifier, identifier.text);
  const imported = importedName(identifier);
  if (imported) {
    for (const declaration of index.variables.get(imported) ?? []) values.push(declaration.initializer!);
  }
  const parameter = enclosingParameter(identifier);
  if (parameter) {
    if (parameter.parameter.initializer) values.push(parameter.parameter.initializer);
    const name = functionName(parameter.fn);
    for (const call of name ? index.calls.get(name) ?? [] : []) {
      const argument = call.arguments[parameter.index];
      if (argument && !ts.isSpreadElement(argument)) values.push(argument);
    }
  }
  return values;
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

/** Every value a variable named `name` is given in the file holding `from`: where it is declared, and each later `name = ...`. */
function variablesNamed(from: ts.Node, name: string): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found.push(node.initializer);
    } else if (
      ts.isBinaryExpression(node) && ASSIGNMENTS.has(node.operatorToken.kind) &&
      ts.isIdentifier(node.left) && node.left.text === name
    ) {
      found.push(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(from.getSourceFile());
  return found;
}

const ASSIGNMENTS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
]);

function importedName(identifier: ts.Identifier): string | undefined {
  for (const statement of identifier.getSourceFile().statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const binding = bindings.elements.find((element) => element.name.text === identifier.text);
    if (binding) return (binding.propertyName ?? binding.name).text;
  }
}

/** The parameter `identifier` names, and its index, in the nearest enclosing function that declares one so named. */
function enclosingParameter(identifier: ts.Identifier): { fn: ts.SignatureDeclaration; index: number; parameter: ts.ParameterDeclaration } | null {
  for (let node: ts.Node | undefined = identifier.parent; node; node = node.parent) {
    if (!ts.isFunctionLike(node)) continue;
    const index = node.parameters.findIndex((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === identifier.text);
    if (index >= 0) return { fn: node, index, parameter: node.parameters[index] };
  }
  return null;
}

/** The name a function is called by: its declared name, or the variable an arrow or function expression is held in. */
function functionName(fn: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.text;
  }
  return null;
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
  return null;
}

/** A property's key: spelled, or computed from a constant whose string value this source shows (`[KEY]: true`). */
function keyNames(name: ts.PropertyName, index: SourceIndex): string[] {
  const spelled = propertyName(name);
  if (spelled !== null) return [spelled];
  if (!ts.isComputedPropertyName(name) || !ts.isIdentifier(name.expression)) return [];
  return valuesOf(name.expression, index).filter(ts.isStringLiteralLike).map((value) => value.text);
}

/** Each key this source spells into the stored payload `expression`, with the file that spells it. */
function storedKeys(expression: ts.Expression, index: SourceIndex): Array<{ file: string; key: string }> {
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
        for (const key of property.name ? keyNames(property.name, index) : []) keys.push({ file: node.getSourceFile().fileName, key });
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
      for (const value of valuesOf(node, index)) visit(value);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = importedName(node.expression) ?? node.expression.text;
      if (PASS_THROUGH.has(callee)) {
        for (const argument of node.arguments) visit(argument);
      } else {
        for (const fn of index.functions.get(callee) ?? []) for (const returned of returnedExpressions(fn)) visit(returned);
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
  const index = indexSources(files);
  const found = storedPayloads(files).flatMap((payload) => storedKeys(payload, index));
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
  const scan = (code: string, elsewhere = "") => redactedKeys([parse("fixture.ts", code), parse("elsewhere.ts", elsewhere)]);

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

  it("MUTATION: finds a redacted key in a `let` filled in after it is declared", () => {
    expect(scan(`
      async function link() {
        let completionPayload: unknown = null;
        completionPayload = { matchedContactName: "A Person" };
        await completeXeroSyncOperation(operation, { responsePayload: completionPayload });
      }
    `)).toEqual(["fixture.ts: matchedContactName"]);
  });

  it("MUTATION: follows a payload passed to a helper, a computed key built from a constant, and an imported constant", () => {
    expect(scan(`
      import { IMPORTED_PAYLOAD as payload, forward as relay } from "./elsewhere";
      const OUTCOME_KEY = "memberEmail";
      async function keep(claim: Claim, outcome: Record<string, unknown>) {
        await prisma.xeroSyncOperation.updateMany({ data: { responsePayload: sanitizeForJson({ ...outcome, [OUTCOME_KEY]: true }) } });
      }
      async function handBack(claim: Claim, outcome: Record<string, unknown>) { await keep(claim, outcome); }
      async function run() {
        await handBack(claim, { invoiceEmailSuppressed: true });
        await completeXeroSyncOperation(claim, { responsePayload: relay(payload) });
      }
    `, `export const IMPORTED_PAYLOAD = { contactPhone: null }; export function forward(value) { return value; }`)).toEqual([
      "elsewhere.ts: contactPhone",
      "fixture.ts: invoiceEmailSuppressed",
      "fixture.ts: memberEmail",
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

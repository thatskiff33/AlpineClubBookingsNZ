/**
 * Finds where admin code words a refused reply itself instead of through the
 * shared readers in `src/hooks/use-section-edit-state.ts` (#5347,
 * `INV-SSOT-001`). `section-edit-refusal-census.test.ts` describes the rules
 * and holds a fixture for every shape recognised here.
 *
 * Each file is read alone (`singleFileProgram`), so a name is followed to a
 * `const` or an import alias in the same file and no further: a 403 held in a
 * constant another module exports, or a helper in another file that maps the
 * status, is not seen.
 */
import ts from "typescript";
import { unwrap } from "../../../../scripts/lib/ts-unwrap";
import { singleFileProgram } from "./single-file-program";

/** Every tracked source file under these is read, hook adopter or not. */
export const adminRoots = ["src/app/(admin)/", "src/components/admin/"];
const remedies = {
  constructor: "ForbiddenSaveError belongs only in the hook",
  reason: "use saveErrorMessage on the shared refusal",
  status: "delegate the 403 branch to a shared refusal reader",
  generic: "use saveRefusalFromResponse or loadRefusalFromResponse (or FromBody)",
  raw: "read the failed body with saveRefusalFromBody or loadRefusalFromBody",
};
/**
 * The readers that word any failed reply from its `.error`, and what each is
 * handed. A bare 403 read through one shows the word "Forbidden".
 */
const genericReaders = new Map([
  ["apiRefusalFromResponse", "response"],
  ["apiErrorMessageFromResponse", "response"],
  ["apiErrorMessageFromBody", "body"],
  ["formatValidationErrorResponse", "body"],
]);
export interface Site {
  file: string;
  /** For the failure message only: a baseline entry never names a line. */
  line: number;
  rule: keyof typeof remedies;
  /** The rule and the site's syntax, comments and spacing removed. */
  key: string;
  /** A site no baseline entry may excuse. */
  strict: boolean;
}

/**
 * What separates the sites found from a baseline, as failure lines. The census
 * passes an empty baseline: no site is excused (#5347). Entries are spent one
 * per site, so a second copy of a listed site fails, and so does an entry left
 * over once its site has gone; the census's own tests exercise both.
 */
export function differences(sites: Site[], baseline: Record<string, readonly string[]>) {
  const remaining = Object.entries(baseline).flatMap(([file, keys]) => keys.map(key => `${file}: ${key}`));
  const errors: string[] = [];
  for (const { file, line, rule, key, strict } of sites) {
    const index = strict ? -1 : remaining.indexOf(`${file}: ${key}`);
    if (index < 0) errors.push(`${file}:${line}: ${key} — ${remedies[rule]}`);
    else remaining.splice(index, 1);
  }
  return errors.concat(remaining.map(entry => `stale: ${entry}`)).sort();
}

const printer = ts.createPrinter({ removeComments: true });
function syntax(node: ts.Node) {
  return printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).replace(/\s+/g, " ");
}

/** Follows a name to what it stands for within the file. */
function bindings(checker: ts.TypeChecker) {
  function resolve(expression: ts.Expression): ts.Expression {
    let value = unwrap(expression);
    const seen = new Set<ts.Node>();
    while (ts.isIdentifier(value) && !seen.has(value)) {
      seen.add(value);
      const decl = checker.getSymbolAtLocation(value)?.valueDeclaration;
      if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer ||
          !(decl.parent.flags & ts.NodeFlags.Const)) break;
      value = unwrap(decl.initializer);
    }
    return value;
  }

  function name(expression: ts.Expression) {
    const value = resolve(expression);
    if (ts.isPropertyAccessExpression(value)) return value.name.text;
    if (!ts.isIdentifier(value)) return undefined;
    const decl = checker.getSymbolAtLocation(value)?.declarations?.[0];
    if (!decl) return value.text;
    if (ts.isImportSpecifier(decl)) return (decl.propertyName ?? decl.name).text;
  }
  return { resolve, name, checker };
}

type Bindings = ReturnType<typeof bindings>;
function status(expression: ts.Expression) {
  const value = unwrap(expression);
  return ts.isIdentifier(value) ? value.text === "status" :
    ts.isPropertyAccessExpression(value) && value.name.text === "status";
}

/** `status === 404`, either way round, with the code a literal or a local constant. */
function comparison(node: ts.Expression, { resolve }: Bindings) {
  if (!ts.isBinaryExpression(node)) return;
  const operator = node.operatorToken.getText();
  if (!["==", "===", "!=", "!=="].includes(operator)) return;
  const [subject, code] = status(node.left) ? [node.left, node.right] : [node.right, node.left];
  const value = resolve(code);
  if (status(subject) && ts.isNumericLiteral(value)) {
    return { subject, matches: operator.startsWith("="), code: Number(value.text) };
  }
}

/** A test that is true or false for a 403: a comparison, `[...].includes(status)` or `new Set([...]).has(status)`. */
function statusTest(node: ts.Expression, local: Bindings) {
  const test = comparison(node, local);
  if (test?.code === 403) return test;
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  const [subject] = node.arguments;
  if (!subject || !status(subject)) return;
  const method = node.expression.name.text;
  let list = local.resolve(node.expression.expression);
  if (method === "has" && ts.isNewExpression(list) && list.expression.getText() === "Set" && list.arguments?.[0]) {
    list = local.resolve(list.arguments[0]);
  } else if (method !== "includes") return;
  if (ts.isArrayLiteralExpression(list) && list.elements.some(item => {
    const value = local.resolve(item);
    return ts.isNumericLiteral(value) && Number(value.text) === 403;
  })) return { subject, matches: true };
}

/** The statement or expression that runs when the status is 403, where the test alone decides it. */
function branch(test: ts.Expression, matches: boolean) {
  let current = test;
  while (true) {
    const parent = current.parent;
    if (ts.isParenthesizedExpression(parent)) current = parent;
    else if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
      matches = !matches;
      current = parent;
    } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && matches) {
      current = parent;
    } else if (ts.isIfStatement(parent) && parent.expression === current) {
      return matches ? parent.thenStatement : parent.elseStatement;
    } else if (ts.isConditionalExpression(parent) && parent.condition === current) {
      return matches ? parent.whenTrue : parent.whenFalse;
    } else return;
  }
}

/** A body handed to a shared reader is this reply's unless it is traced to another one. */
function ownBody(body: ts.Expression, target: ts.Expression, local: Bindings) {
  const value = unwrap(body);
  // `wordedForbiddenRefusal(null)` reads no body at all.
  if (value.kind === ts.SyntaxKind.NullKeyword || ts.isObjectLiteralExpression(value) ||
      (ts.isIdentifier(value) && value.text === "undefined")) return false;
  const from = ts.isPropertyAccessExpression(value) && value.name.text === "body"
    ? syntax(value.expression) : responseOf(value, local);
  return !from || !ts.isPropertyAccessExpression(target) || from === syntax(target.expression);
}

/**
 * Whether the 403 branch starts by handing this same reply to a shared reader:
 * thrown, returned, kept in a `const` that is read, or passed on
 * (`setError(saveErrorMessage(await saveRefusalFromResponse(res, copy),
 * copy))`). A reader called as a statement of its own, kept and never read, or
 * handed only to `console`, throws its answer away.
 */
function delegates(node: ts.Node | undefined, subject: ts.Expression, local: Bindings): boolean {
  if (!node) return false;
  if (ts.isBlock(node)) return delegates(node.statements[0], subject, local);
  if (ts.isVariableStatement(node)) {
    const [declaration] = node.declarationList.declarations;
    const names = ts.isIdentifier(declaration.name) ? [declaration.name] :
      declaration.name.elements.flatMap(element => ts.isBindingElement(element) && ts.isIdentifier(element.name) ? [element.name] : []);
    return names.some(name => reads(name, local.checker).length) && delegates(declaration.initializer, subject, local);
  }
  if (ts.isExpressionStatement(node)) {
    const call = unwrap(ts.isAwaitExpression(node.expression) ? node.expression.expression : node.expression);
    if (!ts.isCallExpression(call) || /^console\./.test(call.expression.getText())) return false;
    return call.arguments.some(argument => delegates(argument, subject, local));
  }
  if (ts.isThrowStatement(node) || ts.isReturnStatement(node) || ts.isAwaitExpression(node) ||
      ts.isParenthesizedExpression(node) || ts.isPropertyAccessExpression(node)) {
    return delegates(node.expression, subject, local);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return delegates(node.left, subject, local);
  }
  if (ts.isNewExpression(node)) return !!node.arguments?.some(argument => delegates(argument, subject, local));
  if (!ts.isCallExpression(node) || !node.arguments[0]) return false;
  const reader = local.name(node.expression);
  const argument = unwrap(node.arguments[0]);
  const target = unwrap(subject);
  if (reader === "wordedForbiddenRefusal") return ownBody(argument, target, local);
  if (reader === "saveRefusalFromBody" || reader === "loadRefusalFromBody") {
    return syntax(argument) === syntax(target) && (!node.arguments[1] || ownBody(node.arguments[1], target, local));
  }
  if (reader === "saveRefusalFromResponse" || reader === "loadRefusalFromResponse") {
    return ts.isPropertyAccessExpression(target) && syntax(argument) === syntax(target.expression);
  }
  return node.arguments.some(passed => delegates(passed, subject, local));
}

function exits(statement: ts.Statement): boolean {
  if (ts.isBlock(statement)) return statement.statements.some(exits);
  return ts.isReturnStatement(statement) || ts.isThrowStatement(statement);
}

/** Fields a failed reply's body carries whatever the route meant to say. */
const failureFields = ["ok", "success", "error"];

/** This reply's own code, read off its body or through `apiErrorCodeFromBody`: another object's `.code` says nothing about it. */
function replyCode(expression: ts.Expression, local: Bindings, receiver?: string) {
  const value = local.resolve(expression);
  const body = ts.isPropertyAccessExpression(value) && value.name.text === "code" ? value.expression :
    ts.isCallExpression(value) && local.name(value.expression) === "apiErrorCodeFromBody" ? value.arguments[0] : undefined;
  return !!body && (!receiver || responseOf(body, local) === receiver);
}

/**
 * What a condition says about the code that runs when it is `truth`:
 * `excluded` when a bare 403 cannot be there (the reply was ok, the status is
 * another code, or the route's own code or field was matched), `failure` when
 * a failed reply that may be a 403 is, `unknown` otherwise.
 */
function conditionPath(expression: ts.Expression, truth: boolean, local: Bindings, receiver?: string): string {
  const value = unwrap(expression);
  if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
    return conditionPath(value.operand, !truth, local, receiver);
  }
  if (ts.isPropertyAccessExpression(value) && value.name.text === "ok" &&
      (!receiver || syntax(value.expression) === receiver)) return truth ? "excluded" : "failure";
  const test = comparison(value, local);
  if (test && (!receiver || (ts.isPropertyAccessExpression(test.subject) && syntax(test.subject.expression) === receiver))) {
    if ((test.matches === truth) !== (test.code === 403)) return "excluded";
    if (test.code === 403) return "failure";
  }
  if (ts.isBinaryExpression(value) && /^[!=]==?$/.test(value.operatorToken.getText()) &&
      (replyCode(value.left, local, receiver) || replyCode(value.right, local, receiver)) &&
      value.operatorToken.getText().startsWith("=") === truth) return "excluded";
  // A field only the route's own answer carries (`data.keptPending`): a bare 403 has none.
  if (truth && receiver && ts.isPropertyAccessExpression(value) && !failureFields.includes(value.name.text) &&
      responseOf(value.expression, local) === receiver) return "excluded";
  if (ts.isBinaryExpression(value) && ["&&", "||"].includes(value.operatorToken.getText())) {
    const parts = [value.left, value.right].map(part => conditionPath(part, truth, local, receiver));
    const both = value.operatorToken.getText() === (truth ? "&&" : "||");
    if (both ? parts.includes("excluded") : parts.every(part => part === "excluded")) return "excluded";
    if (parts.includes("failure")) return "failure";
  }
  return "unknown";
}

/**
 * A callback written inline in a call (`setErrors((current) => ({ ... }))`)
 * runs where it is written, so the conditions around the call still decide
 * its path. A callback that itself names the reply (`.then((res) => ...)`)
 * starts a new one.
 */
function inlineCallback(node: ts.Node, receiver?: string) {
  return (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isCallExpression(node.parent) && node.parent.arguments.includes(node) &&
    !node.parameters.some(parameter => parameter.name.getText() === receiver);
}

/** `conditionPath` over every condition around `node` and every earlier `if` that left. */
function failurePath(node: ts.Node, local: Bindings, receiver?: string) {
  let failure = false;
  for (let child = node; child.parent; child = child.parent) {
    if (ts.isFunctionLike(child.parent) && !inlineCallback(child.parent, receiver)) break;
    const parent = child.parent;
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      for (const prior of parent.statements) {
        if (prior === child) break;
        if (!ts.isIfStatement(prior) || !exits(prior.thenStatement)) continue;
        if (!receiver && !comparison(prior.expression, local)) continue;
        const path = conditionPath(prior.expression, false, local, receiver);
        if (path === "excluded") return path;
        if (path === "failure") failure = true;
      }
    }
    if (!ts.isIfStatement(parent) && !ts.isConditionalExpression(parent)) continue;
    const condition = ts.isIfStatement(parent) ? parent.expression : parent.condition;
    if (condition === child) continue;
    const positive = child === (ts.isIfStatement(parent) ? parent.thenStatement : parent.whenTrue);
    const path = conditionPath(condition, positive, local, receiver);
    if (path === "excluded") return path;
    if (path === "failure") failure = true;
  }
  return failure ? "failure" : "unknown";
}

/** The `const` name an expression is kept in, if it is. */
function kept(node: ts.Expression) {
  let value = node;
  while (ts.isAwaitExpression(value.parent) || unwrap(value.parent as ts.Expression) !== value.parent) {
    value = value.parent as ts.Expression;
  }
  const declaration = value.parent;
  if (ts.isVariableDeclaration(declaration) && declaration.initializer === value && ts.isIdentifier(declaration.name)) {
    return declaration.name;
  }
}

/** Every later read of a declared name. */
function reads(name: ts.Identifier, checker: ts.TypeChecker) {
  const symbol = checker.getSymbolAtLocation(name);
  const found: ts.Identifier[] = [];
  function collect(current: ts.Node) {
    if (ts.isIdentifier(current) && current !== name) {
      const read = ts.isShorthandPropertyAssignment(current.parent)
        ? checker.getShorthandAssignmentValueSymbol(current.parent) : checker.getSymbolAtLocation(current);
      if (read === symbol) found.push(current);
    }
    ts.forEachChild(current, collect);
  }
  if (symbol) collect(name.getSourceFile());
  return found;
}

/** Whether a reader's result is shown: a result kept in a variable counts where the variable is read. */
function displayed(node: ts.Expression, local: Bindings, checker: ts.TypeChecker, receiver?: string) {
  const name = kept(node);
  if (!name) return true;
  return reads(name, checker).some(current => {
    if (ts.isBinaryExpression(current.parent) && current.parent.right === current &&
        current.parent.operatorToken.getText() === "&&" &&
        conditionPath(current.parent.left, true, local, receiver) === "excluded") return false;
    return failurePath(current, local, receiver) !== "excluded" &&
      !(ts.isBinaryExpression(current.parent) && ["===", "!==", "==", "!="].includes(current.parent.operatorToken.getText()));
  });
}

/**
 * The expression that puts a failed reply's `.error` in front of the officer:
 * a fallback (`body.error ?? copy`), either arm of a choice (`typeof
 * body.error === "string" ? body.error : copy`), an argument, an object
 * property, or the value returned or thrown, alone or joined into a sentence
 * by a template or a `+`. A read that is only tested (`typeof
 * body.error`, `body.error === CODE`, `body.error.details`, `body.error ||
 * other ? copy : more`) is none of these.
 */
function shown(error: ts.Expression): ts.Node | undefined {
  let value = error;
  for (;;) {
    const outer = value.parent;
    if (ts.isTemplateSpan(outer)) value = outer.parent;
    else if (ts.isBinaryExpression(outer) && (outer.operatorToken.kind === ts.SyntaxKind.PlusToken ||
        (outer.right === value && outer.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken))) value = outer;
    else if (unwrap(outer as ts.Expression) !== outer) value = outer as ts.Expression;
    else break;
  }
  const parent = value.parent;
  if (ts.isReturnStatement(parent) || ts.isThrowStatement(parent)) return parent;
  if (ts.isBinaryExpression(parent)) {
    if (!["??", "||"].includes(parent.operatorToken.getText())) return;
    let choice: ts.Node = parent;
    while (ts.isParenthesizedExpression(choice.parent)) choice = choice.parent;
    const tested = (ts.isConditionalExpression(choice.parent) && choice.parent.condition === choice) ||
      (ts.isIfStatement(choice.parent) && choice.parent.expression === choice);
    return tested ? undefined : parent;
  }
  if (ts.isConditionalExpression(parent)) return parent.condition === value ? undefined : parent;
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.arguments?.includes(value) ? parent : undefined;
  if (ts.isPropertyAssignment(parent)) return parent;
}

/** The reply a parsed body came from (`res.json()`, `readApiObjectOrNull(res)`), as source text. */
function responseOf(body: ts.Expression, local: Bindings) {
  let value = local.resolve(body);
  if (ts.isAwaitExpression(value)) value = unwrap(value.expression);
  if (!ts.isCallExpression(value)) return;
  if (ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === "catch") {
    return responseOf(value.expression.expression, local);
  }
  if (ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === "json") return syntax(value.expression.expression);
  if (value.arguments[0] && /^read/.test(value.expression.getText())) return syntax(value.arguments[0]);
}

/**
 * `if (!body.settings) throw …(apiErrorMessageFromBody(body, …))`: a 2xx body
 * of the wrong shape, not a refusal. `!body.ok` and the like test the failure
 * itself, and the `else` of such a check is not the wrong-shape path. Only a
 * helper handed the reply (`policyFrom(response, …)`) is read this way: its
 * caller has already turned the failure away. A body parsed where the reply
 * was fetched and never checked may still be a bare 403.
 */
function checksPayload(node: ts.CallExpression, body: ts.Expression, local: Bindings, receiver?: string) {
  const helper = ts.findAncestor(node, ts.isFunctionLike);
  const position = helper?.parameters.findIndex(parameter => parameter.name.getText() === receiver) ?? -1;
  if (!helper || position < 0) return false;
  // A named helper only ever called directly, each time after the caller has
  // turned a failed reply away: a callback (`.then(onReply)`) runs on the
  // reply as fetched.
  const declared = ts.isFunctionDeclaration(helper) ? helper.name :
    ts.isVariableDeclaration(helper.parent) && ts.isIdentifier(helper.parent.name) ? helper.parent.name : undefined;
  if (!declared) return false;
  const uses = reads(declared, local.checker);
  if (!uses.length || !uses.every(use => {
    const call = use.parent;
    const reply = ts.isCallExpression(call) && call.expression === use ? call.arguments[position] : undefined;
    return !!reply && failurePath(call, local, syntax(reply)) === "excluded";
  })) return false;
  const guard = ts.findAncestor(node, ts.isIfStatement);
  if (!guard || !ts.isPrefixUnaryExpression(guard.expression)) return false;
  const { thenStatement } = guard;
  if (node.pos < thenStatement.pos || node.end > thenStatement.end) return false;
  const field = guard.expression.operand;
  return ts.isPropertyAccessExpression(field) && syntax(field.expression) === syntax(body) &&
    !failureFields.includes(field.name.text);
}

export function scanRefusals(file: string, text: string) {
  const sites: Site[] = [];
  const admin = adminRoots.some(root => file.startsWith(root));
  if (!admin && !/ForbiddenSaveError|useSectionEditState/.test(text)) return { adopter: false, sites };
  const { source, checker } = singleFileProgram(file, text);
  const local = bindings(checker);
  function adopts(node: ts.Node): boolean {
    return (ts.isCallExpression(node) && local.name(node.expression) === "useSectionEditState") || !!ts.forEachChild(node, adopts);
  }
  const adopter = text.includes("useSectionEditState") && adopts(source);
  function report(node: ts.Node, rule: Site["rule"], strict = false) {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    sites.push({ file, line, rule, key: `${rule}: ${syntax(node)}`, strict });
  }
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === "ForbiddenSaveError") report(node, "constructor", true);
    if (admin || adopter) {
      if (ts.isCaseClause(node)) {
        const subject = node.parent.parent.expression;
        const value = local.resolve(node.expression);
        // `case 403: case 401: throw …` runs the next clause that has a body.
        const { clauses } = node.parent;
        const body = clauses.slice(clauses.indexOf(node)).find(clause => clause.statements.length);
        if (status(subject) && ts.isNumericLiteral(value) && Number(value.text) === 403 &&
            !delegates(body?.statements[0], subject, local)) report(node, "status", adopter);
      }
      if (ts.isBinaryExpression(node) || ts.isCallExpression(node)) {
        const test = statusTest(node, local);
        if (test && !delegates(branch(node, test.matches), test.subject, local)) report(node, "status", adopter);
      }
      if (ts.isIdentifier(node) && (node.text === "ADMIN_FORBIDDEN_SAVE_REASON" || node.text === "apiRefusalFromResponse") && adopter) {
        report(node, node.text === "apiRefusalFromResponse" ? "generic" : "reason", true);
      } else if (admin) inspectWording(node);
    }
    ts.forEachChild(node, visit);
  }
  function inspectWording(node: ts.Node) {
    if (!adopter && ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent) && !ts.isBindingElement(node.parent) &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        local.name(node) === "ADMIN_FORBIDDEN_SAVE_REASON") report(node.parent, "reason");
    if (ts.isCallExpression(node)) {
      const reader = local.name(node.expression);
      const handed = reader === undefined ? undefined : genericReaders.get(reader);
      // A hook card's `apiRefusalFromResponse` is already reported, strictly, by name.
      if (handed && !(adopter && reader === "apiRefusalFromResponse")) {
        const [argument] = node.arguments;
        if (!argument) return;
        const body = handed === "body";
        const receiver = body ? responseOf(argument, local) : syntax(argument);
        const path = failurePath(node, local, receiver);
        if (path === "excluded" || !displayed(node, local, checker, receiver)) return;
        if (body && path === "unknown" && checksPayload(node, argument, local, receiver)) return;
        report(node, "generic");
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "error") {
      const receiver = responseOf(node.expression, local);
      if (!receiver && ts.isCallExpression(local.resolve(node.expression))) return;
      inspectRaw(node, receiver);
    }
    // `const { error } = await res.json()`: the same read, spelt as a binding.
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && (node.propertyName ?? node.name).getText() === "error" &&
        ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.initializer) {
      const receiver = responseOf(node.parent.parent.initializer, local);
      if (receiver) for (const read of reads(node.name, checker)) inspectRaw(read, receiver);
    }
  }
  /** A read kept in a `const` is judged where the `const` is read. */
  function inspectRaw(read: ts.Expression, receiver?: string) {
    const name = kept(read);
    if (name) {
      for (const use of reads(name, checker)) inspectRaw(use, receiver);
      return;
    }
    const wording = shown(read);
    if (wording && failurePath(read, local, receiver) === "failure") report(wording, "raw");
  }
  visit(source);
  return { adopter, sites };
}

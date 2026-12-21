import ts from "typescript";
import { unwrap } from "../../../../scripts/lib/ts-unwrap";
import { singleFileProgram } from "./single-file-program";

export const adminRoots = ["src/app/(admin)/", "src/components/admin/"];
const remedies = {
  constructor: "ForbiddenSaveError belongs only in the hook",
  reason: "use saveErrorMessage on the shared refusal",
  status: "delegate the 403 branch to a shared refusal reader",
  generic: "use saveRefusalFromResponse or loadRefusalFromResponse (or FromBody)",
  raw: "read the failed body with saveRefusalFromBody or loadRefusalFromBody",
};
export interface Site {
  file: string;
  line: number;
  rule: keyof typeof remedies;
  key: string;
  strict: boolean;
}

export function differences(sites: Site[], pending: Record<string, readonly string[]>) {
  const remaining = Object.entries(pending).flatMap(([file, keys]) => keys.map(key => `${file}: ${key}`));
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
  return { resolve, name };
}

type Bindings = ReturnType<typeof bindings>;
function status(expression: ts.Expression) {
  const value = unwrap(expression);
  return ts.isIdentifier(value) ? value.text === "status" :
    ts.isPropertyAccessExpression(value) && value.name.text === "status";
}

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

function delegates(node: ts.Node | undefined, subject: ts.Expression, local: Bindings): boolean {
  if (!node) return false;
  if (ts.isBlock(node)) return delegates(node.statements[0], subject, local);
  if (ts.isThrowStatement(node) || ts.isReturnStatement(node) || ts.isAwaitExpression(node) ||
      ts.isParenthesizedExpression(node) || ts.isPropertyAccessExpression(node)) {
    return delegates(node.expression, subject, local);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return delegates(node.left, subject, local);
  }
  if (!ts.isCallExpression(node) || !node.arguments[0]) return false;
  const reader = local.name(node.expression);
  const argument = unwrap(node.arguments[0]);
  const target = unwrap(subject);
  if (reader === "wordedForbiddenRefusal") return true;
  if (reader === "saveRefusalFromBody" || reader === "loadRefusalFromBody") return syntax(argument) === syntax(target);
  return (reader === "saveRefusalFromResponse" || reader === "loadRefusalFromResponse") &&
    ts.isPropertyAccessExpression(target) && syntax(argument) === syntax(target.expression);
}

function exits(statement: ts.Statement): boolean {
  if (ts.isBlock(statement)) return statement.statements.some(exits);
  return ts.isReturnStatement(statement) || ts.isThrowStatement(statement);
}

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
  if (ts.isBinaryExpression(value) && ["&&", "||"].includes(value.operatorToken.getText())) {
    const parts = [value.left, value.right].map(part => conditionPath(part, truth, local, receiver));
    const both = value.operatorToken.getText() === (truth ? "&&" : "||");
    if (both ? parts.includes("excluded") : parts.every(part => part === "excluded")) return "excluded";
    if (parts.includes("failure")) return "failure";
  }
  return "unknown";
}

function failurePath(node: ts.Node, local: Bindings, receiver?: string) {
  let failure = false;
  for (let child = node; child.parent && !ts.isFunctionLike(child.parent); child = child.parent) {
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

function displayed(node: ts.Expression, local: Bindings, checker: ts.TypeChecker, receiver?: string) {
  const declaration = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return true;
  const { name } = declaration;
  const symbol = checker.getSymbolAtLocation(name);
  function used(current: ts.Node): boolean {
    if (ts.isIdentifier(current) && current !== name && checker.getSymbolAtLocation(current) === symbol) {
      if (ts.isBinaryExpression(current.parent) && current.parent.right === current &&
          current.parent.operatorToken.getText() === "&&" &&
          conditionPath(current.parent.left, true, local, receiver) === "excluded") return false;
      return failurePath(current, local, receiver) !== "excluded" &&
        !(ts.isBinaryExpression(current.parent) && ["===", "!==", "==", "!="].includes(current.parent.operatorToken.getText()));
    }
    return !!ts.forEachChild(current, used);
  }
  return used(declaration.parent.parent.parent);
}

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

function checksPayload(node: ts.CallExpression, body: ts.Expression) {
  const guard = ts.findAncestor(node, ts.isIfStatement);
  if (!guard || !ts.isPrefixUnaryExpression(guard.expression)) return false;
  const field = guard.expression.operand;
  return ts.isPropertyAccessExpression(field) && syntax(field.expression) === syntax(body);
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
        if (status(subject) && ts.isNumericLiteral(value) && Number(value.text) === 403 &&
            !delegates(node.statements[0], subject, local)) report(node, "status", adopter);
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
        local.name(node) === "ADMIN_FORBIDDEN_SAVE_REASON") report(node.parent, "reason");
    if (ts.isCallExpression(node)) {
      const reader = local.name(node.expression);
      if ((reader === "apiRefusalFromResponse" && !adopter) || reader === "apiErrorMessageFromResponse" || reader === "apiErrorMessageFromBody") {
        const [argument] = node.arguments;
        if (!argument) return;
        const body = reader === "apiErrorMessageFromBody";
        const receiver = body ? responseOf(argument, local) : syntax(argument);
        const path = failurePath(node, local, receiver);
        if (path === "excluded" || !displayed(node, local, checker, receiver)) return;
        if (body && path === "unknown" && checksPayload(node, argument)) return;
        report(node, "generic");
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "error") {
      const parent = node.parent;
      const fallback = ts.isBinaryExpression(parent) && ["??", "||"].includes(parent.operatorToken.getText());
      const direct = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node);
      const receiver = responseOf(node.expression, local);
      if (!receiver && ts.isCallExpression(local.resolve(node.expression))) return;
      if ((fallback || direct) && failurePath(node, local, receiver) === "failure") {
        report(parent, "raw");
      }
    }
  }
  visit(source);
  return { adopter, sites };
}

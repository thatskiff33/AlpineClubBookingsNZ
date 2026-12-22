/**
 * The function-boundary walk the source censuses share (#4928): which function
 * a node runs in, and how often that function's own body makes a call. A census
 * that pairs an action with its required side effect pairs them per write and
 * in the same function, never per file.
 */
import ts from "typescript";

/** The innermost function around `node`: its own scope, or the source file for top-level code. */
export function enclosingFunction(node: ts.Node): ts.Node {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at)) return at;
  }
  return node.getSourceFile();
}

/**
 * How many times `scope` itself calls `name(...)`, by name. A call inside a
 * nested function does not count: that closure runs whenever it is called, if ever.
 */
export function callsInOwnBody(scope: ts.Node, name: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) count += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(scope, visit);
  return count;
}

/**
 * How many times `scope` itself makes a Prisma delegate call
 * `<client>.<model>.<method>(...)`, matched by the last two property names
 * (`tx.payment.upsert`; an element access such as `tx["payment"]` is not
 * read). A call inside a nested function does not count, as for
 * `callsInOwnBody`.
 */
export function delegateCallsInOwnBody(scope: ts.Node, model: string, method: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && isDelegateCall(node, model, [method])) count += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(scope, visit);
  return count;
}

/** Is `call` a `<client>.<model>.<method>(...)` delegate call, for one of `methods`? */
export function isDelegateCall(call: ts.CallExpression, model: string, methods: readonly string[]): boolean {
  if (!ts.isPropertyAccessExpression(call.expression) || !methods.includes(call.expression.name.text)) return false;
  let receiver: ts.Expression = call.expression.expression;
  while (ts.isParenthesizedExpression(receiver) || ts.isNonNullExpression(receiver) || ts.isAsExpression(receiver) || ts.isSatisfiesExpression(receiver)) receiver = receiver.expression;
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === model;
}

import ts from "typescript";

/**
 * Where a realdb suite builds a whole-club subscription billing preview, and
 * where it reads a preview's `exceptions` or a confirm's `exceptionCount`
 * directly (#5667), for `whole-club-billing-preview-scope-census.test.ts`.
 *
 * The rule is per file and syntactic: nothing here follows a value from the
 * build to the read. A build is scoped only when it is a direct call to
 * `buildSubscriptionBillingPreview` whose first argument is an object literal
 * naming `memberIds`. Everything else counts as whole-club, so what the scan
 * cannot see fails closed: an argument built elsewhere, a spread, the builder
 * passed as a value or renamed, `memberIds: undefined` or `memberIds: []`
 * (which the builder runs whole-club). A read is the name in a property
 * position, or as a string: `x.exceptions`, `x["exceptions"]`,
 * `{ exceptions } = x`, `{ exceptionCount: 0 }`, `toHaveProperty("exceptionCount")`.
 * Types are skipped; they read nothing.
 */
export interface WholeClubBillingPreviewScan {
  /** 1-based lines of each build with no member scope the scan can see. */
  wholeClubBuilds: number[];
  /** Each direct read, as `line: name`. An offender only where `wholeClubBuilds` is not empty. */
  rawExceptionReads: string[];
}

const BUILDER = "buildSubscriptionBillingPreview";
const SCOPE = "memberIds";
const READS = new Set(["exceptions", "exceptionCount"]);

function inType(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node; p; p = p.parent) if (ts.isTypeNode(p)) return true;
  return false;
}

/** `memberIds` given a value that could name members: not `undefined`, `null` or `[]`. */
function namesMembers(argument: ts.Expression | undefined): boolean {
  if (!argument || !ts.isObjectLiteralExpression(argument)) return false;
  if (argument.properties.some(ts.isSpreadAssignment)) return false;
  return argument.properties.some((property) => {
    if (ts.isShorthandPropertyAssignment(property)) return property.name.text === SCOPE;
    if (!ts.isPropertyAssignment(property) || property.name.getText() !== SCOPE) return false;
    const value = property.initializer;
    if (ts.isIdentifier(value) && value.text === "undefined") return false;
    if (value.kind === ts.SyntaxKind.NullKeyword) return false;
    return !(ts.isArrayLiteralExpression(value) && value.elements.length === 0);
  });
}

/** True when this mention of the builder is a build the scan cannot see a member scope on. */
function isWholeClubBuild(name: ts.Identifier): boolean {
  const parent = name.parent;
  // Bringing the name into the file builds nothing; its uses are judged where they are.
  if (ts.isImportSpecifier(parent)) return false;
  if (ts.isBindingElement(parent) && parent.name === name && !parent.propertyName) return false;
  const callee = ts.isPropertyAccessExpression(parent) && parent.name === name ? parent : name;
  const call = callee.parent;
  if (!ts.isCallExpression(call) || call.expression !== callee) return true;
  return !namesMembers(call.arguments[0]);
}

function isRead(node: ts.Node): boolean {
  if (ts.isStringLiteralLike(node)) return READS.has(node.text);
  if (!ts.isIdentifier(node) || !READS.has(node.text)) return false;
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isBindingElement(parent)) return (parent.propertyName ?? parent.name) === node;
  return (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === node;
}

export function scanWholeClubBillingPreview(file: string, text: string): WholeClubBillingPreviewScan {
  const scan: WholeClubBillingPreviewScan = { wholeClubBuilds: [], rawExceptionReads: [] };
  if (!text.includes(BUILDER)) return scan;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node) => {
    if (!inType(node)) {
      if (ts.isIdentifier(node) && node.text === BUILDER && isWholeClubBuild(node)) scan.wholeClubBuilds.push(line(node));
      if (isRead(node)) scan.rawExceptionReads.push(`${line(node)}: ${ts.isStringLiteralLike(node) ? node.text : node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scan;
}

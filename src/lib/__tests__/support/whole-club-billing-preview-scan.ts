import ts from "typescript";

import type * as billing from "@/lib/membership-subscription-billing";

import { propertyName, unwrap } from "../../../../scripts/audit/ts-call-site-scan";

/**
 * Where a realdb suite builds a whole-club subscription billing preview, and
 * where it reads a preview's `exceptions` or a confirm's `exceptionCount`
 * directly (#5667), for `whole-club-billing-preview-scope-census.test.ts`.
 *
 * The rule is per file and syntactic: nothing here follows a value from the
 * build to the read. A build is scoped only when it is a direct call to
 * `buildSubscriptionBillingPreview` whose first argument is an object literal
 * giving `memberIds` an array literal with something in it. Everything else
 * counts as whole-club, so what the scan cannot see fails closed: an argument
 * built elsewhere, a spread, the builder passed as a value or renamed,
 * `memberIds` given a variable, `undefined` or `[]` (the builder runs the last
 * two whole-club). A read is the name in a property position, or as a string:
 * `x.exceptions`, `x["exceptions"]`, `{ exceptions } = x`,
 * `{ exceptionCount: 0 }`, `toHaveProperty("exceptionCount")`. Types are
 * skipped; they read nothing.
 *
 * What it does not see: an array literal made only of a spread of an empty
 * list (`memberIds: [...none]`), and a read that never names the field (a
 * snapshot, `toEqual` on the whole preview or confirm result, a rest binding).
 */
export interface WholeClubBillingPreviewScan {
  /** 1-based lines of each build with no member scope the scan can see. */
  wholeClubBuilds: number[];
  /** Each direct read, as `line: name`. An offender only where `wholeClubBuilds` is not empty. */
  rawExceptionReads: string[];
}

// Each name is checked against the production types, so a rename there fails
// the typecheck here instead of leaving the census guarding a name nothing uses.
type BuildPreview = (typeof billing)["buildSubscriptionBillingPreview"];
type ConfirmPreview = (typeof billing)["confirmSubscriptionBillingPreview"];
const BUILDER = "buildSubscriptionBillingPreview" satisfies keyof typeof billing;
const SCOPE = "memberIds" satisfies keyof Parameters<BuildPreview>[0];
const READS: ReadonlySet<string> = new Set([
  "exceptions" satisfies keyof Awaited<ReturnType<BuildPreview>>,
  "exceptionCount" satisfies keyof Awaited<ReturnType<ConfirmPreview>>,
]);

function inType(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node; p; p = p.parent) if (ts.isTypeNode(p)) return true;
  return false;
}

/**
 * `memberIds` written out as an array with something in it. A variable could
 * hold `undefined` or nothing, which the builder runs whole-club, so only the
 * literal counts.
 */
function namesMembers(argument: ts.Expression | undefined): boolean {
  if (!argument || !ts.isObjectLiteralExpression(argument)) return false;
  if (argument.properties.some(ts.isSpreadAssignment)) return false;
  return argument.properties.some((property) => {
    if (!ts.isPropertyAssignment(property) || propertyName(property.name) !== SCOPE) return false;
    const members = unwrap(property.initializer);
    return ts.isArrayLiteralExpression(members) && members.elements.length > 0;
  });
}

/** True when this mention of the builder, by name or as a string, is a build the scan cannot see a member scope on. */
function isWholeClubBuild(name: ts.Identifier | ts.StringLiteralLike): boolean {
  const parent = name.parent;
  // Bringing the name into the file unrenamed builds nothing; its uses are judged where they are.
  if (ts.isImportSpecifier(parent)) return parent.propertyName === name;
  if (ts.isBindingElement(parent) && parent.name === name && !parent.propertyName) return false;
  const viaMember =
    (ts.isPropertyAccessExpression(parent) && parent.name === name) ||
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === name);
  const callee = viaMember ? parent : name;
  const call = callee.parent;
  if (!ts.isCallExpression(call) || call.expression !== callee) return true;
  return !namesMembers(call.arguments[0]);
}

function namesBuilder(node: ts.Node): node is ts.Identifier | ts.StringLiteralLike {
  return (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === BUILDER;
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
      if (namesBuilder(node) && isWholeClubBuild(node)) scan.wholeClubBuilds.push(line(node));
      if (isRead(node)) scan.rawExceptionReads.push(`${line(node)}: ${ts.isStringLiteralLike(node) ? node.text : node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scan;
}

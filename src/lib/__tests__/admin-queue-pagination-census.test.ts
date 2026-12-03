/**
 * Every officer queue that reads a row-capped admin route pages through it
 * (INV-OPS-020, #4960).
 *
 * #297 capped these routes at one page; the screens kept reading only the
 * first page with no total, so the oldest requests were silently out of
 * reach. This census walks every client file under `src/`, finds each one
 * that fetches a capped queue route, and requires it to page through the
 * shared hook and render the shared `Pagination`. A file reading one of these
 * routes for something other than its list must be named in `NOT_A_QUEUE_LIST`
 * with the reason. The routes themselves must answer through `adminListPage`
 * so every client reads the same keys.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { escapeRegExp } from "@/lib/escape-regexp";

import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");

/**
 * Each capped officer queue route, and the source files that build its
 * response: the route itself or the lib function it hands the read to.
 */
const CAPPED_QUEUE_ROUTES: Record<string, readonly string[]> = {
  "/api/admin/mcp/grants": ["src/app/api/admin/mcp/grants/route.ts"],
  "/api/admin/member-applications": ["src/app/api/admin/member-applications/route.ts"],
  "/api/admin/refund-requests": ["src/app/api/admin/refund-requests/route.ts"],
  "/api/admin/booking-reviews": ["src/app/api/admin/booking-reviews/route.ts"],
  "/api/admin/booking-change-requests": ["src/app/api/admin/booking-change-requests/route.ts"],
  "/api/admin/booking-requests": ["src/app/api/admin/booking-requests/route.ts"],
  "/api/admin/membership-cancellation-requests": ["src/lib/membership-cancellation-admin.ts"],
  "/api/admin/member-lifecycle-action-requests": ["src/lib/member-lifecycle-actions.ts"],
  "/api/admin/booking-exception-requests": ["src/lib/booking-exception-request-service.ts"],
  "/api/admin/deletion-requests": ["src/app/api/admin/deletion-requests/route.ts"],
  "/api/admin/maintenance-reports": ["src/app/api/admin/maintenance-reports/route.ts"],
  "/api/admin/communications/history": ["src/app/api/admin/communications/history/route.ts"],
};

/** Client files that read a capped queue route without listing its rows. */
const NOT_A_QUEUE_LIST: Record<string, string> = {};

const SHARED_HOOK = "@/components/admin/use-admin-queue-page";
const SHARED_PAGER = "@/components/admin/admin-pagination";

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      files.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function isClientFile(source: string): boolean {
  return /^\s*["']use client["']/.test(source);
}

/** The capped routes a file names as a fetch target (the collection, not a record). */
function cappedRoutesRead(code: string): string[] {
  return Object.keys(CAPPED_QUEUE_ROUTES).filter((route) =>
    new RegExp(`${escapeRegExp(route)}(?=[?"'\`])`).test(code),
  );
}

/**
 * The text of one top-level `const` declaration, from its name to the `;`
 * that ends it, or null when there is none or it never ends. Brackets and string literals are skipped over, so a
 * `;` inside either does not end it early.
 */
function constDeclaration(code: string, name: string): string | null {
  const start = new RegExp(`\\bconst\\s+${escapeRegExp(name)}\\b[^=]*=`).exec(code);
  if (!start) return null;
  let depth = 0;
  for (let i = start.index + start[0].length; i < code.length; i += 1) {
    const char = code[i];
    if (char === '"' || char === "'" || char === "`") {
      // Skip the literal, honouring escapes.
      for (i += 1; i < code.length && code[i] !== char; i += 1) {
        if (code[i] === "\\") i += 1;
      }
    } else if (char === "(" || char === "{" || char === "[") {
      depth += 1;
    } else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
    } else if (char === ";" && depth === 0) {
      return code.slice(start.index, i);
    }
  }
  // Unterminated: read nothing rather than the declarations after it.
  return null;
}

/**
 * Where the route's query schema is declared: the route file itself, and the
 * declaration of each schema the route parses with that it imports from an
 * `@/lib` module (shared with the AI app catalogue, ALP-719). Only that one
 * declaration is read, never the rest of its module, so a route that parses a
 * schema without paging fields fails even when a sibling schema has them.
 */
function querySchemaSources(routeFile: string): string[] {
  const code = stripComments(readFileSync(routeFile, "utf8"));
  const sources = [code];
  const parsed = new Set([...code.matchAll(/\b(\w+)\.(?:safeParse|parse)\(/g)].map((match) => match[1]));
  for (const match of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*"@\/lib\/([^"]+)"/g)) {
    const base = path.join(SRC, "lib", match[2] ?? "");
    const schemaModule = [`${base}.ts`, path.join(base, "index.ts")].find((candidate) => existsSync(candidate));
    if (!schemaModule) continue;
    for (const specifier of (match[1] ?? "").split(",")) {
      // `exported as local`: the route parses with the local name.
      const [exported, local = exported] = specifier.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/);
      if (!exported || !local || !parsed.has(local)) continue;
      const declaration = constDeclaration(stripComments(readFileSync(schemaModule, "utf8")), exported);
      if (declaration) sources.push(declaration);
    }
  }
  return sources;
}

function queueReaders(): Map<string, string[]> {
  const readers = new Map<string, string[]>();
  for (const file of sourceFiles(SRC)) {
    const source = readFileSync(file, "utf8");
    if (!isClientFile(source)) continue;
    const routes = cappedRoutesRead(stripComments(source));
    if (routes.length > 0) readers.set(relative(file), routes);
  }
  return readers;
}

/**
 * #5361 (PR #5658 review): the rows a screen renders are the hook's to hand
 * out, and a failed read is the hook's to hold. A source-text regex over the
 * name given to `rowsFor` was easy to defeat (the argument is often derived:
 * `shownBookings = pinned ? [pinned, ...bookings] : bookings`, and a list
 * rendered from `bookings` instead passed every word check), so the checks
 * below read the screen's syntax tree.
 */
function parseScreen(code: string): ts.SourceFile {
  return ts.createSourceFile("screen.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function nodesOf<T extends ts.Node>(root: ts.Node, guard: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node): void => {
    if (guard(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

type FunctionNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration;

function isFunctionNode(node: ts.Node): node is FunctionNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function enclosingFunctions(node: ts.Node): FunctionNode[] {
  const chain: FunctionNode[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isFunctionNode(parent)) chain.push(parent);
  }
  return chain;
}

/** The identifiers an expression reads: never a property name or a key. */
function identifiersRead(root: ts.Node): string[] {
  return nodesOf(root, ts.isIdentifier)
    .filter((node) => isReference(node))
    .map((node) => node.text);
}

/** An identifier that reads a value, not one that names a property, a binding or a type. */
function isReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent)) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent)) return false;
  return true;
}

function isHookCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useAdminQueuePage";
}

/** `x.rowsFor(...)` or a bare `rowsFor(...)`, with the receiver's name (`rowsFor` when bare). */
function isRowsForCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return (
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "rowsFor") ||
    (ts.isIdentifier(callee) && callee.text === "rowsFor")
  );
}

function receiverOf(call: ts.CallExpression): string {
  const callee = call.expression;
  return ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : callee.getText();
}

/** What the screen takes from each `useAdminQueuePage` it calls or is handed. */
interface HookBindings {
  hookCount: number;
  /** Names that stand for a hook's whole result: its variable, or a prop typed as it. */
  handles: Set<string>;
  /** Names bound to a hook's `fail`, with how many hooks each is bound for. */
  failBindings: Map<string, number>;
  /** Names bound to a hook's `loadError`. */
  loadErrorNames: Set<string>;
}

function hookBindings(sf: ts.SourceFile): HookBindings {
  const hookCalls = nodesOf(sf, isHookCall);
  const handles = new Set<string>();
  for (const call of hookCalls) {
    const declaration = call.parent;
    if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
      handles.add(declaration.name.text);
    }
  }
  // A child handed a hook's result by its parent types the prop as it.
  for (const signature of nodesOf(sf, ts.isPropertySignature)) {
    if (signature.type?.getText().includes("useAdminQueuePage") && ts.isIdentifier(signature.name)) {
      handles.add(signature.name.text);
    }
  }
  const failBindings = new Map<string, number>();
  const loadErrorNames = new Set<string>();
  for (const declaration of nodesOf(sf, ts.isVariableDeclaration)) {
    const { name, initializer } = declaration;
    if (!initializer || !ts.isObjectBindingPattern(name)) continue;
    const fromHook = isHookCall(initializer) || (ts.isIdentifier(initializer) && handles.has(initializer.text));
    if (!fromHook) continue;
    for (const element of name.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const property = element.propertyName?.getText() ?? element.name.text;
      if (property === "fail") {
        failBindings.set(element.name.text, (failBindings.get(element.name.text) ?? 0) + 1);
      }
      if (property === "loadError") loadErrorNames.add(element.name.text);
    }
  }
  return { hookCount: hookCalls.length, handles, failBindings, loadErrorNames };
}

/** Calls of the names bound to a hook's `fail`, and of `handle.fail(...)`. */
function failCallsOf(sf: ts.SourceFile, bindings: HookBindings): Map<string, number> {
  const calls = new Map<string, number>();
  for (const call of nodesOf(sf, ts.isCallExpression)) {
    const callee = call.expression;
    let name: string | null = null;
    if (ts.isIdentifier(callee) && bindings.failBindings.has(callee.text)) name = callee.text;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "fail" && bindings.handles.has(callee.expression.getText())) {
      name = callee.getText();
    }
    if (name) calls.set(name, (calls.get(name) ?? 0) + 1);
  }
  return calls;
}

/**
 * The state a `rowsFor(...)` call is handed, resolved to where it comes from:
 * each identifier its argument reads (never a property name), and for each one
 * that is a `const` in the screen's own scope chain, the identifiers its
 * initialiser reads, and so on. `shownBookings` in
 * `rowsFor(shownBookings)` resolves to `shownBookings`, `pinnedBooking` and
 * `bookings`. State and props come from a destructuring or a hook, so they are
 * where the resolving stops.
 */
function rawStateBehind(call: ts.CallExpression): Set<string> {
  const scopes = enclosingFunctions(call);
  const resolved = new Set<string>();
  const pending = call.arguments.flatMap((argument) => identifiersRead(argument));
  while (pending.length > 0) {
    const name = pending.pop() as string;
    if (resolved.has(name)) continue;
    resolved.add(name);
    for (const scope of scopes) {
      const body = scope.body;
      if (!body || !ts.isBlock(body)) continue;
      const declaration = body.statements
        .filter(ts.isVariableStatement)
        .flatMap((statement) => [...statement.declarationList.declarations])
        .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name);
      if (!declaration) continue;
      const init = declaration.initializer;
      // A hook's result is where state and props begin, except `useMemo`,
      // which only derives one value from others.
      const isOtherHook =
        init !== undefined && ts.isCallExpression(init) && /^use(?!Memo\b)/.test(init.expression.getText());
      if (init && !isOtherHook) pending.push(...identifiersRead(init));
      break;
    }
  }
  return resolved;
}

/** Array methods and members that consume a list: using one on raw state is rendering from a copy of it. */
const LIST_USES = new Set([
  "map", "filter", "slice", "forEach", "flatMap", "some", "every",
  "find", "findIndex", "reduce", "sort", "length", "at", "join", "concat",
]);

/** The name a function is declared under: `function name() {}` or `const name = () => {}`. */
function declaredName(fn: FunctionNode): string | null {
  if (ts.isFunctionDeclaration(fn) && fn.name) return fn.name.text;
  const declaration = fn.parent;
  return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) ? declaration.name.text : null;
}

/** Whether a function body writes JSX, which makes it a render helper or an inner component. */
function writesJsx(fn: FunctionNode): boolean {
  return (
    nodesOf(fn, ts.isJsxElement).length > 0 ||
    nodesOf(fn, ts.isJsxSelfClosingElement).length > 0 ||
    nodesOf(fn, ts.isJsxFragment).length > 0
  );
}

/** Names called straight from a JSX expression (`{renderRows()}`), not from a handler inside one. */
function namesCalledInJsx(root: ts.Node): Set<string> {
  const names = new Set<string>();
  for (const call of nodesOf(root, ts.isCallExpression)) {
    if (!ts.isIdentifier(call.expression)) continue;
    for (let up: ts.Node | undefined = call.parent; up && up !== root; up = up.parent) {
      if (isFunctionNode(up)) break;
      if (ts.isJsxExpression(up)) {
        names.add(call.expression.text);
        break;
      }
    }
  }
  return names;
}

/**
 * A function the render itself runs: an array method's callback, `useMemo`'s,
 * a helper or inner component that writes JSX, or a function the JSX calls.
 * Event handlers and effects are not: raw state is how a decision finds its row.
 */
function runsDuringRender(fn: FunctionNode, calledInJsx: ReadonlySet<string>): boolean {
  const call = fn.parent;
  if (ts.isCallExpression(call) && (call.arguments as readonly ts.Node[]).includes(fn)) {
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee) && LIST_USES.has(callee.name.text)) return true;
    if (ts.isIdentifier(callee) && callee.text === "useMemo") return true;
  }
  const name = declaredName(fn);
  return writesJsx(fn) || (name !== null && calledInJsx.has(name));
}

function isDependencyArray(node: ts.Node): boolean {
  const call = node.parent;
  return (
    ts.isArrayLiteralExpression(node) &&
    ts.isCallExpression(call) &&
    call.arguments.includes(node) &&
    /^use[A-Z]/.test(ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : call.expression.getText())
  );
}

/**
 * Whether this reference to raw state feeds the list the screen shows: the
 * state, or one property of it, used as a list (`.map`, `.filter`, `.slice`,
 * `.length`, an index, ...), or the whole of it handed on (spread, copied into
 * a variable, passed as a prop or an argument, returned). The state read as a
 * test (`data ? ... : ...`), compared (`booking === pinnedBooking`) or for a
 * scalar (`data.total`) is not. `allowed` names the lists a screen shows that
 * are not its rows (`payload.lodges`, the lodge filter).
 */
function consumesAsRows(id: ts.Identifier, allowed: ReadonlySet<string>, listsOnly = false): boolean {
  let current: ts.Node = id;
  const properties: string[] = [];
  const keyOf = () => [id.text, ...properties.slice(0, 1)].join(".");
  for (;;) {
    const parent: ts.Node = current.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
      const name = parent.name.text;
      if (LIST_USES.has(name) && properties.length <= 1) return !allowed.has(keyOf());
      properties.push(name);
      if (properties.length > 1) return false;
      current = parent;
    } else if (ts.isElementAccessExpression(parent) && parent.expression === current) {
      return !listsOnly && properties.length <= 1 && !allowed.has(keyOf());
    } else if (
      ts.isParenthesizedExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent)
    ) {
      current = parent;
    } else if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.right === current))
    ) {
      current = parent;
    } else if (ts.isConditionalExpression(parent) && parent.condition !== current) {
      current = parent;
    } else {
      break;
    }
  }
  if (properties.length > 0 || listsOnly) return false;
  const parent = current.parent;
  return (
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent) ||
    ts.isJsxExpression(parent) ||
    ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(current as ts.Expression) === true) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isReturnStatement(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === current) ||
    (ts.isVariableDeclaration(parent) && parent.initializer === current) ||
    (ts.isArrowFunction(parent) && parent.body === current)
  );
}

/**
 * The raw state a screen renders its list from, instead of what `rowsFor`
 * handed back. Only the render is read: the screen's own function body, the
 * callbacks it hands to array methods and `useMemo`, and not its event
 * handlers, effects or fetches, where raw state is how a decision finds its
 * row. The `rowsFor` argument, the declarations that derive it, and
 * dependency arrays are not reads of the list either. With `listsOnly`, only
 * a list method on the state counts (`cards.map(...)`), for state the
 * `rowsFor` argument is not built from, where an index or a pass-through is
 * how a keyed record is read.
 */
function rawStateRenderedBy(
  call: ts.CallExpression,
  raw: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
  { names = raw, listsOnly = false }: { names?: ReadonlySet<string>; listsOnly?: boolean } = {},
): string[] {
  const screen = enclosingFunctions(call)[0];
  if (!screen) return [];
  const found = new Set<string>();
  const calledInJsx = namesCalledInJsx(screen);
  const visit = (node: ts.Node): void => {
    if (isFunctionNode(node) && node !== screen && !runsDuringRender(node, calledInJsx)) return;
    if (node === call || isDependencyArray(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && raw.has(node.name.text)) return;
    if (ts.isIdentifier(node) && names.has(node.text) && isReference(node) && consumesAsRows(node, allowed, listsOnly)) {
      found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  if (screen.body) visit(screen.body);
  return [...found];
}

const RAW_ROWS = "renders rows from state the hook did not hand out";
const REMEDY = ": render the hook's rows, or rename a parameter that only shares the state's name";

/** The declaration a `rowsFor(...)` result lands in, through `??`, `||`, parentheses and casts. */
function declarationOf(call: ts.CallExpression): ts.VariableDeclaration | null {
  let node: ts.Node = call;
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isNonNullExpression(node.parent) ||
    ts.isAsExpression(node.parent) ||
    ts.isBinaryExpression(node.parent) ||
    ts.isConditionalExpression(node.parent)
  ) {
    node = node.parent;
  }
  return ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent : null;
}

/** `rowsFor(x) ?? raw` or `rowsFor(x) || raw`: the raw state comes back when the hook withholds the rows. */
function fallsBackFromRowsFor(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) {
    node = node.parent;
  }
  const parent = node.parent;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  );
}

/** The names of the screen's own `useState` values, which are state the hook knows nothing of. */
function ownStateNames(screen: ts.Node): Set<string> {
  const names = new Set<string>();
  for (const declaration of nodesOf(screen, ts.isVariableDeclaration)) {
    const { name, initializer } = declaration;
    if (!ts.isArrayBindingPattern(name) || !initializer || !ts.isCallExpression(initializer)) continue;
    if (initializer.expression.getText() !== "useState") continue;
    const first = name.elements[0];
    if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name)) names.add(first.name.text);
  }
  return names;
}

/** Lists a screen renders from state of its own, beside the hook's rows, by screen, with why. */
const OWN_STATE_LISTS: Record<string, Record<string, string>> = {
  "src/app/(admin)/admin/membership/membership-cancellations/page.tsx": {
    orphanedLinks: "the family links an approval cleared, listed in a notice; not a queue's rows",
  },
  "src/components/admin/maintenance/maintenance-queue-section.tsx": {
    detail: "the answers of the one report open in its dialog; not a queue's rows",
  },
};

/** Lists a screen renders from raw state that are not its rows, by screen, with why. */
const NOT_ROW_LISTS: Record<string, Record<string, string>> = {
  "src/components/admin/maintenance/maintenance-queue-section.tsx": {
    "payload.lodges": "the lodge filter's options, not the reports",
  },
};

/**
 * What a queue list must do to reach every row, and to show only the rows of
 * the page asked for; empty when it does. Besides paging and rendering the
 * pager, a list must not let a slower read for a page or filter the officer
 * has left replace the one now shown (it calls the hook's `beginLoad`), and
 * must not unmount its pager while a read is in flight, which drops a keyboard
 * user's focus to the page body on every page change.
 *
 * #5361: rows are the hook's to hand out, and a failed read is the hook's to
 * hold. Per hook, a list reports each failed read with the hook's own `fail`
 * (not another `fail`, such as an action failure's), renders its rows through
 * that hook's `rowsFor` and reads what it handed back, and says the failure
 * with `AdminLoadError` from the hook's `loadError`, so the officer can try
 * again. And it renders from nothing else: no raw state behind `rowsFor`'s
 * argument is used as a list in the render, whatever the argument was
 * derived from, and `showsPage` is not exposed for a screen to gate on.
 * `file` names the screen so a documented exception applies to it alone.
 */
function queuePagingGaps(code: string, file = ""): string[] {
  const gaps: string[] = [];
  const sf = parseScreen(code);
  const bindings = hookBindings(sf);
  const { hookCount } = bindings;
  if (!code.includes(`"${SHARED_HOOK}"`) || hookCount === 0) {
    gaps.push("pages through useAdminQueuePage");
  }
  if (!code.includes(`"${SHARED_PAGER}"`) || !/<Pagination\b/.test(code)) {
    gaps.push("renders the shared Pagination");
  }
  // One `beginLoad()` call per hook, so a screen paging two queues guards both.
  const guardCalls = (code.match(/\bbegin\w*Load\s*\(\s*\)/g) ?? []).length;
  if (guardCalls < hookCount) {
    gaps.push("guards a list read with beginLoad");
  }
  // Each hook's failed list reads are reported to that hook, so its rows go
  // with them. The binding is renamed when one screen pages two queues.
  const failCalls = failCallsOf(sf, bindings);
  const failSites = [...bindings.failBindings.values()].reduce((sum, count) => sum + count, 0) +
    [...failCalls.keys()].filter((name) => name.includes(".")).length;
  const unreported = [...bindings.failBindings].filter(([name, count]) => (failCalls.get(name) ?? 0) < count);
  if (failSites < hookCount || unreported.length > 0) {
    gaps.push("reports a failed list read with the hook's fail");
  }
  const rowsForCalls = nodesOf(sf, isRowsForCall);
  const fallbacks = rowsForCalls.filter(fallsBackFromRowsFor);
  if (fallbacks.length > 0) {
    gaps.push("falls back to raw state when rowsFor hands back null (rowsFor(...) ?? ...)");
  }
  const declared = rowsForCalls.filter((call) => !fallsBackFromRowsFor(call) && declarationOf(call) !== null);
  const receivers = new Set(declared.map(receiverOf));
  if (declared.length < hookCount || receivers.size < hookCount) {
    gaps.push("renders its rows through the hook's rowsFor");
  }
  const unused = declared
    .map((call) => (declarationOf(call) as ts.VariableDeclaration).name as ts.Identifier)
    .filter(
      (name) =>
        nodesOf(sf, ts.isIdentifier).filter((node) => node.text === name.text && node !== name && isReference(node))
          .length === 0,
    );
  if (unused.length > 0) {
    gaps.push(`renders what rowsFor hands back (${unused.map((name) => name.text).join(", ")} is never read)`);
  }
  const allowed = new Set(Object.keys(NOT_ROW_LISTS[file] ?? {}));
  const rendered = new Set(
    declared.flatMap((call) => rawStateRenderedBy(call, rawStateBehind(call), allowed)),
  );
  if (rendered.size > 0) {
    gaps.push(`${RAW_ROWS} (${[...rendered].sort().join(", ")})${REMEDY}`);
  }
  const ownAllowed = new Set(Object.keys(OWN_STATE_LISTS[file] ?? {}));
  const ownLists = new Set(
    declared.flatMap((call) => {
      const screen = enclosingFunctions(call)[0];
      if (!screen) return [];
      const raw = rawStateBehind(call);
      const own = new Set([...ownStateNames(screen)].filter((name) => !raw.has(name) && !ownAllowed.has(name)));
      return rawStateRenderedBy(call, raw, new Set(), { names: own, listsOnly: true });
    }),
  );
  if (ownLists.size > 0) {
    gaps.push(
      `renders a list from state of its own, beside the hook's rows (${[...ownLists].sort().join(", ")}): ` +
        "render the hook's rows, or name the list in OWN_STATE_LISTS with why it is not the queue",
    );
  }
  {
    const sayingFailure = nodesOf(sf, ts.isJsxOpeningLikeElement).filter((element) => {
      if (element.tagName.getText() !== "AdminLoadError") return false;
      const message = element.attributes.properties
        .filter(ts.isJsxAttribute)
        .find((attribute) => attribute.name.getText() === "message")?.initializer;
      if (!message || !ts.isJsxExpression(message) || !message.expression) return false;
      const expression = message.expression;
      return ts.isPropertyAccessExpression(expression)
        ? expression.name.text === "loadError" && bindings.handles.has(expression.expression.getText())
        : ts.isIdentifier(expression) && bindings.loadErrorNames.has(expression.text);
    });
    if (sayingFailure.length < hookCount) {
      gaps.push("says a failed read with AdminLoadError from the hook's loadError");
    }
  }
  if (/\bshowsPage\b/.test(code)) {
    gaps.push("leaves the page check to rowsFor (no showsPage)");
  }
  if (/!\s*\w*[lL]oading\s*&&\s*[\w.]*[pP]agination\b/.test(code)) {
    gaps.push("keeps the pager mounted through a read");
  }
  return gaps;
}

const APPROVALS = "src/components/admin/booking-requests/booking-approvals-panel.tsx";
const PUBLIC_REQUESTS = "src/components/admin/booking-requests/public-booking-requests-panel.tsx";
const CHANGE_REQUESTS = "src/components/admin/booking-requests/booking-change-requests-panel.tsx";
const REFUND_REQUESTS = "src/app/(admin)/admin/finance/refund-requests/page.tsx";
const CANCELLATIONS = "src/app/(admin)/admin/membership/membership-cancellations/page.tsx";
const MAINTENANCE = "src/components/admin/maintenance/maintenance-queue-section.tsx";

function screenSource(file: string): string {
  return stripComments(readFileSync(path.join(ROOT, file), "utf8"));
}

/**
 * A synthetic case's change to a real screen's source. It refuses a target
 * that is not there, so a renamed variable cannot turn a mutation into a
 * no-op that the census then "catches" nothing of.
 */
function mutate(source: string, from: string | RegExp, to: string): string {
  const probe = typeof from === "string" ? from : new RegExp(from.source, from.flags.replace("g", ""));
  const present = typeof probe === "string" ? source.includes(probe) : probe.test(source);
  expect(present, `the mutation's target is gone from the screen: ${String(from)}`).toBe(true);
  return source.replace(from, to);
}

describe("row-capped officer queues page through every row (INV-OPS-020)", () => {
  const readers = queueReaders();

  it("finds a reader for every capped route, so an empty walk cannot pass", () => {
    const covered = new Set([...readers.values()].flat());
    expect([...covered].sort()).toEqual(Object.keys(CAPPED_QUEUE_ROUTES).sort());
  });

  it("enumerates the queue lists it polices", () => {
    const lists = [...readers.keys()].filter((file) => !(file in NOT_A_QUEUE_LIST)).sort();
    expect(lists).toEqual([
      "src/app/(admin)/admin/finance/refund-requests/page.tsx",
      "src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx",
      "src/app/(admin)/admin/membership/member-applications/page.tsx",
      "src/app/(admin)/admin/membership/membership-cancellations/page.tsx",
      "src/app/(admin)/admin/messages/communications/_components/send-history-card.tsx",
      "src/app/(admin)/admin/system/ai-connections/ai-connections-client.tsx",
      "src/components/admin/booking-requests/booking-approvals-panel.tsx",
      "src/components/admin/booking-requests/booking-change-requests-panel.tsx",
      "src/components/admin/booking-requests/policy-exception-requests-panel.tsx",
      "src/components/admin/booking-requests/public-booking-requests-panel.tsx",
      "src/components/admin/maintenance/maintenance-queue-section.tsx",
    ]);
  });

  it("every queue list pages through the shared hook and renders Pagination", () => {
    const failures = [...readers.keys()]
      .filter((file) => !(file in NOT_A_QUEUE_LIST))
      .flatMap((file) => {
        const code = stripComments(readFileSync(path.join(ROOT, file), "utf8"));
        return queuePagingGaps(code, file).map((gap) => `${file}: ${gap}`);
      });
    expect(failures).toEqual([]);
  });

  it("each exemption still reads a capped route and gives a reason", () => {
    for (const [file, reason] of Object.entries(NOT_A_QUEUE_LIST)) {
      expect(existsSync(path.join(ROOT, file)), `${file} is gone; drop its exemption`).toBe(true);
      expect(readers.has(file), `${file} no longer reads a capped route; drop its exemption`).toBe(true);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("each documented exception still applies to a queue list and gives a reason", () => {
    const lists = new Set([...readers.keys()]);
    const tables = { NOT_ROW_LISTS, OWN_STATE_LISTS };
    for (const [table, byFile] of Object.entries(tables)) {
      for (const [file, entries] of Object.entries(byFile)) {
        expect(lists.has(file), `${table}: ${file} is not a queue list; drop its entry`).toBe(true);
        expect(Object.keys(entries).length).toBeGreaterThan(0);
        const source = screenSource(file);
        for (const [name, reason] of Object.entries(entries)) {
          const state = name.split(".")[0];
          expect(
            new RegExp(`\\b${state}\\b`).test(source),
            `${table}: ${file} no longer has ${state}; drop its entry`,
          ).toBe(true);
          expect(reason.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("every capped route answers through adminListPage", () => {
    const failures = Object.entries(CAPPED_QUEUE_ROUTES).flatMap(([route, files]) => {
      const answers = files.some((file) =>
        /\badminListPage\s*\(/.test(stripComments(readFileSync(path.join(ROOT, file), "utf8"))),
      );
      return answers ? [] : [route];
    });
    expect(failures).toEqual([]);
  });

  it("every capped route's schema spreads adminListPageQueryFields", () => {
    // The schema is in the route, or is the one the route parses with,
    // declared in a lib module (shared with the AI app catalogue, ALP-719).
    const failures = Object.keys(CAPPED_QUEUE_ROUTES).filter((route) => {
      const file = path.join(ROOT, "src/app", `${route}/route.ts`);
      return !querySchemaSources(file).some((code) => /\.\.\.adminListPageQueryFields\b/.test(code));
    });
    expect(failures).toEqual([]);
  });

  it("the gap check fails a list with no pager (mutation canary)", () => {
    const panel = screenSource(APPROVALS);
    expect(queuePagingGaps(panel, APPROVALS)).toEqual([]);
    expect(queuePagingGaps(mutate(panel, /<Pagination\b/g, "<Paginatio"), APPROVALS)).toEqual([
      "renders the shared Pagination",
    ]);
    expect(queuePagingGaps(mutate(panel, /\buseAdminQueuePage\s*\(/g, "useState("), APPROVALS)).toEqual([
      "pages through useAdminQueuePage",
    ]);
  });

  it("the gap check refuses every way of showing rows the hook has not handed out (synthetic cases, #5361)", () => {
    const panel = screenSource(APPROVALS);
    const declaration = "const listedBookings = queuePage.rowsFor(shownBookings);";
    expect(queuePagingGaps(panel, APPROVALS)).toEqual([]);

    // The hook is called, but the rows are rendered straight from state.
    const direct = mutate(mutate(panel, declaration, ""), /\blistedBookings\b/g, "shownBookings");
    expect(queuePagingGaps(direct, APPROVALS)).toEqual(["renders its rows through the hook's rowsFor"]);

    // rowsFor is taken from the hook but never called for the render.
    const destructuredOnly = mutate(
      mutate(panel, declaration, "const { rowsFor } = queuePage;"),
      /\blistedBookings\b/g,
      "shownBookings",
    );
    expect(queuePagingGaps(destructuredOnly, APPROVALS)).toEqual(["renders its rows through the hook's rowsFor"]);

    // rowsFor is called, but the render ignores what it hands back.
    const ignored = mutate(
      mutate(panel, /\blistedBookings\b/g, "shownBookings"),
      "const shownBookings = queuePage.rowsFor(shownBookings);",
      declaration,
    );
    expect(queuePagingGaps(ignored, APPROVALS)).toEqual([
      "renders what rowsFor hands back (listedBookings is never read)",
      `${RAW_ROWS} (shownBookings)${REMEDY}`,
    ]);

    // A failed read that is never reported, so its rows would stay.
    expect(queuePagingGaps(mutate(panel, /(?<![\w$.])fail\s*\(/g, "void ("), APPROVALS)).toEqual([
      "reports a failed list read with the hook's fail",
    ]);

    // A screen gating rows itself on showsPage, as before rowsFor.
    expect(queuePagingGaps(`${panel}\nconst gate = queuePage.showsPage;`, APPROVALS)).toEqual([
      "leaves the page check to rowsFor (no showsPage)",
    ]);

    // The hook's rows, or the raw state when it withholds them: the failed
    // page's old rows come back, which is the defect the hook exists to end.
    const withheld = mutate(panel, declaration, "const listedBookings = queuePage.rowsFor(shownBookings) ?? shownBookings;");
    expect(queuePagingGaps(withheld, APPROVALS)).toEqual([
      "falls back to raw state when rowsFor hands back null (rowsFor(...) ?? ...)",
      "renders its rows through the hook's rowsFor",
    ]);
    const withheldOr = mutate(panel, declaration, "const listedBookings = (queuePage.rowsFor(shownBookings) || bookings);");
    expect(queuePagingGaps(withheldOr, APPROVALS)).toEqual([
      "falls back to raw state when rowsFor hands back null (rowsFor(...) ?? ...)",
      "renders its rows through the hook's rowsFor",
    ]);
  });

  it("the gap check refuses a list rendered from the state rowsFor's argument was built from (PR #5658 review)", () => {
    const panel = screenSource(APPROVALS);
    // `shownBookings` is `pinnedBooking ? [pinnedBooking, ...bookings] : bookings`:
    // the base state is `bookings`, and the argument's own name is not it.
    expect(panel).toMatch(/const shownBookings = pinnedBooking\s*\? \[pinnedBooking, \.\.\.bookings\]\s*: bookings;/);
    const risk = [`${RAW_ROWS} (bookings)${REMEDY}`];
    const declaration = "const listedBookings = queuePage.rowsFor(shownBookings);";
    const after = (added: string) => mutate(panel, declaration, `${declaration}\n${added}`);

    // The shape the review named: a card list mapped from `bookings`, with the
    // hook's `listedBookings` still used for the empty-state test.
    expect(queuePagingGaps(mutate(panel, "listedBookings.map(", "bookings.map("), APPROVALS)).toEqual(risk);
    // Chained and sliced copies of it.
    expect(
      queuePagingGaps(mutate(panel, "listedBookings.map(", "bookings.filter((entry) => entry).map("), APPROVALS),
    ).toEqual(risk);
    expect(queuePagingGaps(mutate(panel, "listedBookings.map(", "bookings.slice().map("), APPROVALS)).toEqual(risk);
    expect(
      queuePagingGaps(mutate(panel, "listedBookings.map(", "bookings.flatMap((entry) => [entry]).map("), APPROVALS),
    ).toEqual(risk);
    // The empty message tested on the raw state.
    expect(queuePagingGaps(mutate(panel, "listedBookings.length === 0", "bookings.length === 0"), APPROVALS)).toEqual(risk);
    // The raw state handed to a child, copied, or memoised.
    expect(
      queuePagingGaps(mutate(panel, "{viewOnlyBanner}\n      <div", "{viewOnlyBanner}<Rows rows={bookings} />\n      <div"), APPROVALS),
    ).toEqual(risk);
    expect(queuePagingGaps(after("const copy = bookings;"), APPROVALS)).toEqual(risk);
    expect(queuePagingGaps(after("const copy = [...bookings];"), APPROVALS)).toEqual(risk);
    expect(queuePagingGaps(after("const copy = useMemo(() => bookings.slice(), [bookings]);"), APPROVALS)).toEqual(risk);
    expect(queuePagingGaps(after("const first = bookings[0];"), APPROVALS)).toEqual(risk);

    // A function declared in the screen and called from the JSX, or an inner
    // component, is the render too, even when it writes no JSX of its own.
    const callsRows = (fn: string) =>
      mutate(after(fn), "{viewOnlyBanner}\n      <div", "{viewOnlyBanner}{renderRows()}\n      <div");
    expect(queuePagingGaps(callsRows("function renderRows() { return bookings.map((entry) => entry.id); }"), APPROVALS)).toEqual(risk);
    expect(queuePagingGaps(callsRows("const renderRows = () => bookings.map((entry) => entry.id);"), APPROVALS)).toEqual(risk);
    expect(
      queuePagingGaps(after("const Raw = () => <ul>{bookings.map((entry) => <li key={entry.id} />)}</ul>;"), APPROVALS),
    ).toEqual(risk);

    // Reading raw state is how a handler or effect finds its row, so they are
    // not the render; a dependency list and a comparison are not a list either.
    expect(
      queuePagingGaps(after("function find(id: string) { return bookings.find((entry) => entry.id === id); }"), APPROVALS),
    ).toEqual([]);
    expect(queuePagingGaps(after("useEffect(() => { void bookings.length; }, [bookings]);"), APPROVALS)).toEqual([]);
    expect(queuePagingGaps(after("const sameAsPinned = (id: string) => id === pinnedBooking?.id;"), APPROVALS)).toEqual([]);
    // A handler the JSX calls from an attribute is a handler, not the render.
    expect(
      queuePagingGaps(
        mutate(
          after("function findRow(id: string) { return bookings.find((entry) => entry.id === id); }"),
          "{viewOnlyBanner}\n      <div",
          "{viewOnlyBanner}<button onClick={() => findRow(\"x\")} />\n      <div",
        ),
        APPROVALS,
      ),
    ).toEqual([]);

    // `useMemo` only derives one value from others: the pinned-request screens
    // build `shownRequests` with it, and its inputs are the raw state.
    const publicRequests = screenSource(PUBLIC_REQUESTS);
    expect(publicRequests).toMatch(/const shownRequests = useMemo\(/);
    expect(queuePagingGaps(publicRequests, PUBLIC_REQUESTS)).toEqual([]);
    expect(queuePagingGaps(mutate(publicRequests, "listedRequests.map(", "requests.map("), PUBLIC_REQUESTS)).toEqual([
      `${RAW_ROWS} (requests)${REMEDY}`,
    ]);

    // A page-wide scalar on an object-valued state is not its rows, but a
    // list read from one of its properties is.
    const maintenance = screenSource(MAINTENANCE);
    expect(maintenance).toContain("payload.outstandingCount");
    expect(queuePagingGaps(maintenance, MAINTENANCE)).toEqual([]);
    expect(queuePagingGaps(mutate(maintenance, "reports.map(", "(payload?.reports ?? []).map("), MAINTENANCE)).toEqual([
      `${RAW_ROWS} (payload)${REMEDY}`,
    ]);
    // The filter's lodges are the one list read from raw state, and only there.
    expect(queuePagingGaps(maintenance, "")).toContain(`${RAW_ROWS} (payload)${REMEDY}`);
    expect(queuePagingGaps(screenSource(CHANGE_REQUESTS), CHANGE_REQUESTS)).toEqual([]);

    // A parameter that only shares the state's name is flagged, and the
    // message says to rename it.
    const shadowed = after("const ids = [1].map((bookings) => bookings.length);");
    expect(queuePagingGaps(shadowed, APPROVALS)).toEqual(risk);
    expect(risk[0]).toContain("rename a parameter");
  });

  it("the gap check refuses a second copy of the list kept in state beside the hook's rows (PR #5658 review)", () => {
    const panel = screenSource(APPROVALS);
    const declaration = "const listedBookings = queuePage.rowsFor(shownBookings);";
    const ownList = (name: string) =>
      `renders a list from state of its own, beside the hook's rows (${name}): ` +
      "render the hook's rows, or name the list in OWN_STATE_LISTS with why it is not the queue";

    // `setCards(rows)` beside `setBookings(rows)`, and the cards rendered directly.
    const withCards = mutate(
      mutate(panel, "const [loading, setLoading] = useState(true);", "const [loading, setLoading] = useState(true);\n  const [cards, setCards] = useState<BookingReviewData[]>([]);"),
      "      setBookings(rows);\n",
      "      setBookings(rows);\n      setCards(rows);\n",
    );
    expect(queuePagingGaps(withCards, APPROVALS)).toEqual([]);
    expect(
      queuePagingGaps(mutate(withCards, "listedBookings.map(", "cards.map("), APPROVALS),
    ).toEqual([ownList("cards")]);
    expect(
      queuePagingGaps(mutate(withCards, declaration, `${declaration}\nconst visible = cards.filter(Boolean);`), APPROVALS),
    ).toEqual([ownList("cards")]);
    // Keyed records and the like are read by index, which is not a list.
    expect(
      queuePagingGaps(mutate(panel, declaration, `${declaration}\nconst note = notesById["x"];`), APPROVALS),
    ).toEqual([]);

    // The named exceptions apply to their own screen and state only.
    const cancellations = screenSource(CANCELLATIONS);
    expect(queuePagingGaps(cancellations, CANCELLATIONS)).toEqual([]);
    expect(queuePagingGaps(cancellations, "")).toEqual([ownList("orphanedLinks")]);
  });

  it("the gap check ties failure and rows to the hook, not to another name (synthetic cases)", () => {
    // `fail` on this page is also an action failure's name: only the hook's counts.
    const refund = screenSource(REFUND_REQUESTS);
    expect(queuePagingGaps(refund, REFUND_REQUESTS)).toEqual([]);
    expect(
      queuePagingGaps(mutate(refund, 'fail("Failed to load review queue")', 'failAction("Failed to load review queue")'), REFUND_REQUESTS),
    ).toEqual(["reports a failed list read with the hook's fail"]);

    // Two queues need two hooks' rows: one `rowsFor` used twice is one queue.
    const cancellations = screenSource(CANCELLATIONS);
    expect(queuePagingGaps(cancellations, CANCELLATIONS)).toEqual([]);
    expect(
      queuePagingGaps(mutate(cancellations, "archivePage.rowsFor(archiveData)", "cancellationPage.rowsFor(archiveData)"), CANCELLATIONS),
    ).toEqual(["renders its rows through the hook's rowsFor"]);
    // Two queues need each hook's own failure reported, and each said by AdminLoadError.
    expect(
      queuePagingGaps(mutate(cancellations, /\bfailArchive\s*\(/g, "void ("), CANCELLATIONS),
    ).toEqual(["reports a failed list read with the hook's fail"]);
    expect(
      queuePagingGaps(mutate(cancellations, "message={archivePage.loadError}", 'message="x"'), CANCELLATIONS),
    ).toEqual(["says a failed read with AdminLoadError from the hook's loadError"]);

    // The failure is said by the shared AdminLoadError, from the hook's error.
    const approvals = screenSource(APPROVALS);
    expect(
      queuePagingGaps(mutate(approvals, "message={queuePage.loadError}", 'message="Could not load"'), APPROVALS),
    ).toEqual(["says a failed read with AdminLoadError from the hook's loadError"]);
    expect(queuePagingGaps(mutate(approvals, "message={queuePage.loadError}", "message={error}"), APPROVALS)).toEqual([
      "says a failed read with AdminLoadError from the hook's loadError",
    ]);
    const changes = screenSource(CHANGE_REQUESTS);
    expect(queuePagingGaps(mutate(changes, "message={loadError}", "message={error}"), CHANGE_REQUESTS)).toEqual([
      "says a failed read with AdminLoadError from the hook's loadError",
    ]);
  });

  it("the synthetic cases refuse a mutation whose target has gone, so a rename cannot turn one into a no-op", () => {
    expect(() => mutate("const a = 1;", "const b", "const c")).toThrow(/target is gone/);
    expect(() => mutate("const a = 1;", /\bz\b/g, "y")).toThrow(/target is gone/);
    expect(mutate("const a = 1;", /\ba\b/g, "b")).toBe("const b = 1;");
  });

  it("the gap check fails a list that lets a stale read land or unmounts its pager (mutation canary)", () => {
    const panel = screenSource(APPROVALS);
    expect(queuePagingGaps(panel, APPROVALS)).toEqual([]);
    expect(queuePagingGaps(mutate(panel, /\bbeginLoad\s*\(/g, "begunLoad("), APPROVALS)).toEqual([
      "guards a list read with beginLoad",
    ]);
    expect(
      queuePagingGaps(
        mutate(panel, "{queuePage.pagination ? (", "{!loading && queuePage.pagination ? ("),
        APPROVALS,
      ),
    ).toEqual(["keeps the pager mounted through a read"]);
  });
});

/** The one module allowed to compute a range or read a raw page number. */
const LIST_PAGE_HELPER = "src/lib/admin-list-page.ts";

/** Hand-rolled first-row arithmetic: `(page - 1) * pageSize + 1`. */
const RANGE_START = /\(\s*[\w.]*[pP]age\s*-\s*1\s*\)\s*\*\s*[\w.]+\s*\+\s*1/;

/** A client read of a list page from the URL. */
const PAGE_PARAM_READ = /\.get\(\s*["'](?:page|archivePage|inPage|opPage)["']\s*\)/g;

const PAGE_KEY = String.raw`["'](?:page|archivePage|inPage|opPage)["']`;

/**
 * A hand-rolled page-URL write, in each form the lists used before
 * `setAdminListPageParam`: a page-conditioned `.set` (`if (page > 1)
 * params.set("page", ...)`, braced or not, or `page > 1 ? params.set(...) : ...`),
 * a `setOrDelete("inPage", page > 1 ? ... : "")`, and a bare `.delete("page")`,
 * which is a reset to page 1 and reads `setAdminListPageParam(params, 1)`.
 * A `.set` that always sends the page (an API request builder) is not a URL write.
 */
const PAGE_PARAM_WRITE = new RegExp(
  [
    String.raw`[\w.]+\s*>\s*1\s*(?:\)\s*\{?|\?)\s*[\w.]+\.set\(\s*${PAGE_KEY}`,
    String.raw`\bsetOrDelete\(\s*${PAGE_KEY}\s*,[^;]*?>\s*1`,
    String.raw`\.delete\(\s*${PAGE_KEY}\s*\)`,
  ].join("|"),
);

/** Files that read or carry a page key without parsing it, with the reason. */
const RAW_PAGE_READS: Record<string, string> = {
  "src/components/admin/booking-filters.tsx":
    "carries the URL's page value through a filter change verbatim; the bookings page parses it",
};

/** Raw page-key reads in a file that `parseAdminListPageParam` does not wrap. */
function unparsedPageReads(code: string): string[] {
  return [...code.matchAll(PAGE_PARAM_READ)]
    .filter((match) => !/parseAdminListPageParam\(\s*[\w.]+$/.test(code.slice(0, match.index)))
    .map((match) => match[0]);
}

describe("admin lists share the page parser and range text (INV-OPS-020)", () => {
  // API routes read `page` through their zod schema (`adminListPageQueryFields`).
  const files = sourceFiles(SRC)
    .map(relative)
    .filter((file) => file !== LIST_PAGE_HELPER && !file.startsWith("src/app/api/"));
  const code = new Map(files.map((file) => [file, stripComments(readFileSync(path.join(ROOT, file), "utf8"))]));

  it("no list computes its own first-row number; formatAdminListRange does", () => {
    expect(files.filter((file) => RANGE_START.test(code.get(file)!))).toEqual([]);
  });

  it("every page number read from the URL goes through parseAdminListPageParam", () => {
    const failures = files
      .filter((file) => !(file in RAW_PAGE_READS))
      .flatMap((file) => unparsedPageReads(code.get(file)!).map((read) => `${file}: ${read}`));
    expect(failures).toEqual([]);
  });

  it("every page written into a URL goes through setAdminListPageParam", () => {
    expect(
      files.filter((file) => !(file in RAW_PAGE_READS) && PAGE_PARAM_WRITE.test(code.get(file)!)),
    ).toEqual([]);
  });

  it("enumerates the lists that parse a page key, so an empty walk cannot pass", () => {
    const parsing = files.filter((file) => /\bparseAdminListPageParam\(/.test(code.get(file)!)).sort();
    expect(parsing).toEqual([
      "src/app/(admin)/admin/booking-desk/waitlist/page.tsx",
      "src/app/(admin)/admin/finance/payments/page.tsx",
      "src/app/(admin)/admin/finance/refund-requests/page.tsx",
      "src/app/(admin)/admin/finance/subscriptions/page.tsx",
      "src/app/(admin)/admin/finance/xero/_components/inbound-events-panel.tsx",
      "src/app/(admin)/admin/finance/xero/_components/operations-panel.tsx",
      "src/app/(admin)/admin/membership/member-applications/page.tsx",
      "src/app/(admin)/admin/membership/members/_hooks/use-members-query-state.ts",
      "src/app/(admin)/admin/membership/membership-cancellations/page.tsx",
      "src/app/(admin)/admin/system/audit-log/page.tsx",
      "src/components/admin/booking-requests/booking-approvals-panel.tsx",
      "src/components/admin/booking-requests/booking-change-requests-panel.tsx",
      "src/components/admin/booking-requests/policy-exception-requests-panel.tsx",
      "src/components/admin/booking-requests/public-booking-requests-panel.tsx",
    ]);
  });

  it("each raw-read exemption still reads a page key and gives a reason", () => {
    for (const [file, reason] of Object.entries(RAW_PAGE_READS)) {
      expect(code.has(file), `${file} is gone; drop its exemption`).toBe(true);
      expect(unparsedPageReads(code.get(file)!).length, `${file} parses its page now; drop its exemption`).toBeGreaterThan(0);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("the checks fail a hand-rolled range and an unparsed read (mutation canary)", () => {
    expect(RANGE_START.test("const start = (page - 1) * pageSize + 1")).toBe(true);
    expect(RANGE_START.test("const start = (pagination.page - 1) * pagination.pageSize + 1")).toBe(true);
    expect(unparsedPageReads('parseAdminListPageParam(searchParams.get("opPage"))')).toEqual([]);
    expect(unparsedPageReads('Number(searchParams.get("opPage"))')).toEqual(['.get("opPage")']);
  });

  it("the write check fails every hand-written form and passes the shared writer (mutation canary)", () => {
    const handWritten = [
      'if (page > 1) params.set("page", String(page))',
      'if (archivePageNumber > 1) queueParams.set("archivePage", "2")',
      'if (page > 1) {\n  params.set("page", String(page));\n}',
      'page > 1 ? params.set("page", String(page)) : params.delete("page")',
      'setOrDelete("inPage", page > 1 ? String(page) : "")',
      'params.delete("page")',
      "params.delete('opPage')",
    ];
    for (const write of handWritten) expect(PAGE_PARAM_WRITE.test(write), write).toBe(true);
    const allowed = [
      'setAdminListPageParam(params, page, "opPage")',
      'params.set("page", String(page))',
      'params.set("pageSize", String(pageSize))',
      'params.delete("pageSize")',
    ];
    for (const write of allowed) expect(PAGE_PARAM_WRITE.test(write), write).toBe(false);
  });
});

/**
 * The `page` and `pageSize` a capped route accepts are `adminListPageQueryFields`
 * (page from 1, 25 a page, 100 at most). A schema that spells the same
 * `pageSize` out again is a second definition: change the shared cap and it
 * would keep answering the old one.
 */
const SHARED_PAGE_SIZE_DEFINITION =
  /\bpageSize\s*:\s*z\s*\.coerce\s*\.number\(\s*\)\s*\.int\(\s*\)\s*\.min\(\s*1\s*\)\s*\.max\(\s*100\s*\)(?:\s*\.optional\(\s*\))?\s*\.default\(\s*25\s*\)/;

/**
 * The same for `page`: a route that cannot spread the whole object (the Xero
 * panels size their own page) takes `adminListPageField`. A list with a
 * ceiling of its own (`.max(10_000)`, the image library) is a different rule
 * and does not match.
 */
const SHARED_PAGE_DEFINITION =
  /\bpage\s*:\s*z\s*\.coerce\s*\.number\(\s*\)\s*\.int\(\s*\)\s*\.min\(\s*1\s*\)(?:\s*\.optional\(\s*\))?\s*\.default\(\s*1\s*\)/;

describe("a capped route takes its page fields from one definition (INV-OPS-020)", () => {
  const files = sourceFiles(SRC)
    .map(relative)
    .filter((file) => file !== LIST_PAGE_HELPER);

  it("no schema re-declares the shared page size", () => {
    // Only a file that names `pageSize` can spell it out, so the comment
    // stripper runs on those few rather than on the whole tree.
    const redeclared = files.filter((file) => {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      return source.includes("pageSize") && SHARED_PAGE_SIZE_DEFINITION.test(stripComments(source));
    });
    expect(redeclared).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("no schema re-declares the shared page field", () => {
    const redeclared = files.filter((file) => {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      return source.includes("page") && SHARED_PAGE_DEFINITION.test(stripComments(source));
    });
    expect(redeclared).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("the shared page field is still spelled the way the check looks for it (mutation canary)", () => {
    const helper = stripComments(readFileSync(path.join(ROOT, LIST_PAGE_HELPER), "utf8"));
    expect(helper).toMatch(/adminListPageField\s*=\s*z\.coerce\.number\(\)\.int\(\)\.min\(1\)\.optional\(\)\.default\(1\)/);
    expect(SHARED_PAGE_DEFINITION.test("page: z.coerce.number().int().min(1).optional().default(1),")).toBe(true);
    expect(SHARED_PAGE_DEFINITION.test("page: z.coerce.number().int().min(1).default(1),")).toBe(true);
    expect(SHARED_PAGE_DEFINITION.test("page: z.coerce\n    .number()\n    .int()\n    .min(1)\n    .default(1),")).toBe(true);
    expect(SHARED_PAGE_DEFINITION.test("page: z.coerce.number().int().min(1).max(10_000).default(1),")).toBe(false);
    expect(SHARED_PAGE_DEFINITION.test("page: adminListPageField,")).toBe(false);
  });

  it("the shared page size is still spelled the way the check looks for it (mutation canary)", () => {
    const helper = stripComments(readFileSync(path.join(ROOT, LIST_PAGE_HELPER), "utf8"));
    expect(helper).toMatch(/ADMIN_LIST_MAX_PAGE_SIZE\s*=\s*100/);
    expect(helper).toMatch(/ADMIN_LIST_DEFAULT_PAGE_SIZE\s*=\s*25/);
    expect(
      SHARED_PAGE_SIZE_DEFINITION.test("pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),"),
    ).toBe(true);
    expect(
      SHARED_PAGE_SIZE_DEFINITION.test(
        "pageSize: z.coerce\n    .number()\n    .int()\n    .min(1)\n    .max(100)\n    .default(25),",
      ),
    ).toBe(true);
    expect(
      SHARED_PAGE_SIZE_DEFINITION.test("pageSize: z.coerce.number().int().min(1).max(200).default(50),"),
    ).toBe(false);
  });
});

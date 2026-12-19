/**
 * Which zod refinements test for a line break themselves instead of passing
 * the shared `noCrlf` (#5484, INV-SSOT-001).
 *
 * "No line breaks" is one rule with one definition, `noCrlf` in
 * `src/lib/zod-helpers.ts`. A schema that writes the test again (a regex in the
 * refine, a local helper, a helper in another module under another name) is a
 * second definition: widening what counts as a line break would then have to be
 * done in each copy. A search by name cannot find those, because a copy has any
 * name or none (INV-SSOT-004), so the scan keys on what the refinement READS:
 *
 * - every call to a refinement door (`.refine`, `.superRefine`, and zod 4's
 *   `.check`, `.regex`, `z.custom` and `z.stringFormat`) has the argument that
 *   holds its predicate or pattern followed through the names it mentions:
 *   constants, functions, parameter defaults, destructured bindings, imports
 *   and re-exports, across modules and under any alias;
 * - the walk stops at `noCrlf` itself, the one place the test may live;
 * - a regex or string that names a carriage return, line feed or Unicode line
 *   separator anywhere else on that walk is reported, with where it is.
 *
 * Rewriting is not rejecting. The pattern and replacement of a `.replace` or
 * `.replaceAll` are skipped, so a refinement that strips or folds line breaks
 * before judging something else (a length, a required name) is left alone, and
 * a `.transform` is not a door at all.
 *
 * Names are resolved by the TypeScript binder (one single-file program per
 * module, nothing type-checked), so a parameter or local that shadows a
 * module-level name is not mistaken for it.
 *
 * What it cannot see: a class member or a value built at runtime; a predicate
 * or pattern a schema factory is handed by its caller (only a parameter's own
 * default is read); a character code (`charCodeAt(i) === 10`); a rewrite
 * compared with its input (`v.replace(/\n/g, "") === v`); a `.transform` that
 * raises an issue itself; and a pattern that excludes line breaks without
 * naming one (`/^.*$/`, or an allow-list of characters, which is a different
 * rule). Review still owns those.
 *
 * What it over-reports: a refinement that reads a line break for anything else,
 * itself or in a helper it calls, such as splitting a multi-line field to judge
 * each line or joining its messages with one. The scan cannot tell that from
 * the reject rule, and reporting is the safe direction (INV-SSOT-004). None
 * exists today; the first one gets a reasoned exemption in the census.
 */
import ts from "typescript";

/** The one definition of the "no line breaks" test: the only place a walk may end on one. */
export const LINE_BREAK_REFINEMENT_HOME = { file: "src/lib/zod-helpers.ts", name: "noCrlf" } as const;

/**
 * The schema calls that reject a value on a predicate or pattern the author
 * supplies, each with the `slice` range of the arguments that hold it: the
 * first, except that `.check` takes any number of checks and `z.stringFormat`
 * takes the format's name first.
 */
const REFINEMENT_DOORS: ReadonlyMap<string, readonly [start: number, end?: number]> = new Map([
  ["refine", [0, 1]],
  ["superRefine", [0, 1]],
  ["regex", [0, 1]],
  ["custom", [0, 1]],
  ["check", [0]],
  ["stringFormat", [1, 2]],
]);

/**
 * Rewrites, whose arguments are not a test: stripping or folding line breaks is
 * a different rule from rejecting them.
 */
const REWRITE_METHODS: ReadonlySet<string> = new Set(["replace", "replaceAll"]);

/**
 * Cheap pre-filter, so only the files that could call a door are parsed: one is
 * called as a member, `.refine(` or `["refine"](`, the two shapes `calledMember`
 * reads.
 */
const DOOR_CALL = new RegExp(`(?:\\.|\\[\\s*["'\`])\\s*(?:${[...REFINEMENT_DOORS.keys()].join("|")})\\b`);

/**
 * A carriage return, line feed, or Unicode line or paragraph separator: wider
 * than `noCrlf`, so a copy with a wider rule is found too. The census fails if
 * `noCrlf` comes to reject a character these two patterns do not know.
 */
const LINE_BREAK = /[\r\n\u2028\u2029]/;
/** One of those named by escape in a regex source: `\r`, `\n`, `\cJ`, `\x0A`, `\u000D`, `\u{2028}`. */
const LINE_BREAK_ESCAPE = /\\(?:[rn]|c[JMjm]|x0[aAdD]|u000[aAdD]|u202[89]|u\{0*(?:[aAdD]|202[89])\})/;

/** Whether literal text holds a line break, or a regex escape for one (`\\n` is a backslash, not one). */
export function namesLineBreak(text: string): boolean {
  return LINE_BREAK.test(text) || LINE_BREAK_ESCAPE.test(text.replace(/\\\\/g, ""));
}

/** The source the scan reads: the files to check, and how to follow an import out of one. */
export interface SchemaSources {
  /** Repo-relative paths of the files whose refinements are checked. */
  files: readonly string[];
  read(file: string): string;
  /** The repo-relative file an `@/` or relative specifier names, or null for a package. */
  resolve(fromFile: string, specifier: string): string | null;
}

export interface LineBreakLiteral {
  file: string;
  line: number;
  /** The literal as written. */
  text: string;
}

/** One refinement call that reaches a line-break test. */
export interface LineBreakRefinement {
  file: string;
  line: number;
  /** The door called, such as `refine` or `superRefine`. */
  door: string;
  /** Line-break literals reached outside the shared helper: each is an inline copy. */
  copies: LineBreakLiteral[];
  /** Whether it reaches the shared `noCrlf`. */
  shared: boolean;
}

interface Module {
  file: string;
  source: ts.SourceFile;
  checker: ts.TypeChecker;
}

/** What one refinement's walk has found so far, and where it has been. */
interface Walk {
  copies: Map<string, LineBreakLiteral>;
  shared: boolean;
  seen: Set<ts.Node | string>;
}

/** The member a call's callee names, `.refine(` or `["refine"](`: the node and its text. */
function calledMember(call: ts.CallExpression): { node: ts.Node; name: string } | undefined {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) return { node: callee.name, name: callee.name.text };
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return { node: callee.argumentExpression, name: callee.argumentExpression.text };
  }
  return undefined;
}

/** The literal's text when the node is a regex, string or template part; undefined otherwise. */
function regexOrStringText(node: ts.Node): string | undefined {
  return ts.isRegularExpressionLiteral(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node)
    || ts.isTemplateMiddleOrTemplateTail(node)
    ? node.text
    : undefined;
}

/** An identifier that reads a binding, rather than naming a member, key or declaration. */
function isReference(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === identifier;
  if (ts.isBindingElement(parent)) return parent.initializer === identifier;
  if (ts.isQualifiedName(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  return (parent as ts.NamedDeclaration).name !== identifier;
}

/** The shared helper's own declaration: where a walk stops instead of reporting. */
function isSharedHelper(declaration: ts.Declaration, unit: Module): boolean {
  if (unit.file !== LINE_BREAK_REFINEMENT_HOME.file) return false;
  if (!ts.isVariableDeclaration(declaration) && !ts.isFunctionDeclaration(declaration)) return false;
  const scope = ts.isVariableDeclaration(declaration) ? declaration.parent.parent.parent : declaration.parent;
  return scope === unit.source && declaration.name?.getText(unit.source) === LINE_BREAK_REFINEMENT_HOME.name;
}

/**
 * Every refinement under `sources.files` that reaches a line-break test: the
 * inline copies, and the adopters of the shared helper (so a caller can show
 * the scan is not empty-handed).
 */
export function scanLineBreakRefinements(sources: SchemaSources): LineBreakRefinement[] {
  const modules = new Map<string, Module>();

  const load = (file: string, text: string = sources.read(file)): Module => {
    let unit = modules.get(file);
    if (!unit) {
      const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      // A program of this one file, with imports and the standard library left
      // unresolved: enough for the binder to say which declaration a name reads.
      const program = ts.createProgram({
        rootNames: [file],
        options: { noResolve: true, noLib: true, allowJs: true, jsx: ts.JsxEmit.Preserve },
        host: {
          getSourceFile: (name) => (name === file ? source : undefined),
          getDefaultLibFileName: () => "lib.d.ts",
          writeFile: () => undefined,
          getCurrentDirectory: () => "",
          getCanonicalFileName: (name) => name,
          useCaseSensitiveFileNames: () => true,
          getNewLine: () => "\n",
          fileExists: (name) => name === file,
          readFile: () => undefined,
        },
      });
      unit = { file, source, checker: program.getTypeChecker() };
      modules.set(file, unit);
    }
    return unit;
  };

  const lineOf = (unit: Module, node: ts.Node) =>
    unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1;

  /** Read `node`: record the line-break literals in it and follow the names it mentions. */
  const collect = (node: ts.Node, unit: Module, walk: Walk): void => {
    if (walk.seen.has(node)) return;
    walk.seen.add(node);
    const visit = (child: ts.Node): void => {
      if (ts.isTypeNode(child)) return;
      if (ts.isCallExpression(child) && REWRITE_METHODS.has(calledMember(child)?.name ?? "")) {
        visit(child.expression);
        return;
      }
      const text = regexOrStringText(child);
      if (text !== undefined && namesLineBreak(text)) {
        const literal = { file: unit.file, line: lineOf(unit, child), text: child.getText(unit.source) };
        walk.copies.set(`${unit.file}:${child.getStart(unit.source)}`, literal);
      }
      if (ts.isIdentifier(child) && isReference(child)) {
        const symbol = ts.isShorthandPropertyAssignment(child.parent)
          ? unit.checker.getShorthandAssignmentValueSymbol(child.parent)
          : unit.checker.getSymbolAtLocation(child);
        const member = ts.isPropertyAccessExpression(child.parent) ? child.parent.name.text : undefined;
        for (const declaration of symbol?.declarations ?? []) followDeclaration(declaration, unit, walk, member);
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
  };

  /**
   * Follow the export `name` of `file`, and `member` when a property is read
   * off it; null is a package, which holds no copy of ours.
   */
  const followExport = (file: string | null, name: string, walk: Walk, member?: string): void => {
    if (file === null) return;
    const key = `${file}#${name}#${member ?? ""}`;
    if (walk.seen.has(key)) return;
    walk.seen.add(key);
    const unit = load(file);
    const exports = unit.checker.getSymbolAtLocation(unit.source)?.exports;
    const named = exports?.get(ts.escapeLeadingUnderscores(name));
    for (const declaration of named?.declarations ?? []) followDeclaration(declaration, unit, walk, member);
    if (named) return;
    // `export * from` forwards any name the module does not export itself.
    for (const star of exports?.get(ts.InternalSymbolName.ExportStar)?.declarations ?? []) {
      if (ts.isExportDeclaration(star)) followExport(importedFile(unit, star.moduleSpecifier), name, walk, member);
    }
  };

  const importedFile = (unit: Module, specifier: ts.Expression | undefined): string | null =>
    specifier && ts.isStringLiteralLike(specifier) ? sources.resolve(unit.file, specifier.text) : null;

  /**
   * Read what a declaration binds. `member` is the property read off the name
   * (`helpers.oneLine`): the export wanted when the name is a whole module.
   */
  const followDeclaration = (declaration: ts.Declaration, unit: Module, walk: Walk, member?: string): void => {
    if (isSharedHelper(declaration, unit)) {
      walk.shared = true;
    } else if (ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer) collect(declaration.initializer, unit, walk);
    } else if (ts.isFunctionDeclaration(declaration)) {
      collect(declaration, unit, walk);
    } else if (ts.isParameter(declaration)) {
      // The value is the caller's; only a default is written here.
      if (declaration.initializer) collect(declaration.initializer, unit, walk);
    } else if (ts.isBindingElement(declaration)) {
      // `const { oneLine } = helpers`: read the whole right-hand side, and the
      // element's own default. A destructured parameter has no right-hand side.
      if (declaration.initializer) collect(declaration.initializer, unit, walk);
      let root: ts.Node = declaration;
      while (ts.isBindingElement(root) || ts.isObjectBindingPattern(root) || ts.isArrayBindingPattern(root)) root = root.parent;
      if (ts.isVariableDeclaration(root) && root.initializer) collect(root.initializer, unit, walk);
    } else if (ts.isImportSpecifier(declaration)) {
      const from = importedFile(unit, declaration.parent.parent.parent.moduleSpecifier);
      followExport(from, (declaration.propertyName ?? declaration.name).text, walk, member);
    } else if (ts.isImportClause(declaration)) {
      followExport(importedFile(unit, declaration.parent.moduleSpecifier), "default", walk, member);
    } else if (ts.isNamespaceImport(declaration)) {
      if (member) followExport(importedFile(unit, declaration.parent.parent.moduleSpecifier), member, walk);
    } else if (ts.isNamespaceExport(declaration)) {
      // `export * as rules from "./rules"`, read as `rules.oneLine` by an importer.
      if (member) followExport(importedFile(unit, declaration.parent.moduleSpecifier), member, walk);
    } else if (ts.isExportSpecifier(declaration)) {
      const exported = declaration.parent.parent;
      if (exported.moduleSpecifier) {
        const name = (declaration.propertyName ?? declaration.name).text;
        followExport(importedFile(unit, exported.moduleSpecifier), name, walk, member);
      } else {
        const local = unit.checker.getExportSpecifierLocalTargetSymbol(declaration);
        for (const target of local?.declarations ?? []) followDeclaration(target, unit, walk, member);
      }
    } else if (ts.isExportAssignment(declaration)) {
      collect(declaration.expression, unit, walk);
    }
  };

  const found: LineBreakRefinement[] = [];
  for (const file of sources.files) {
    const text = sources.read(file);
    if (!DOOR_CALL.test(text)) continue;
    const unit = load(file, text);
    const visit = (node: ts.Node): void => {
      const door = ts.isCallExpression(node) ? calledMember(node) : undefined;
      const holding = door && REFINEMENT_DOORS.get(door.name);
      if (ts.isCallExpression(node) && door && holding) {
        const walk: Walk = { copies: new Map(), shared: false, seen: new Set() };
        for (const subject of node.arguments.slice(...holding)) collect(subject, unit, walk);
        if (walk.shared || walk.copies.size > 0) {
          found.push({
            file,
            line: lineOf(unit, door.node),
            door: door.name,
            copies: [...walk.copies.values()],
            shared: walk.shared,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(unit.source);
  }
  return found;
}

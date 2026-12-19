/**
 * The one way a source census builds a TypeScript program over a single file
 * (INV-SSOT-001): the file alone, in memory, with its imports and the standard
 * library left unresolved.
 *
 * Such a program answers binder questions only: which declaration a name in
 * the file reads (a local, a parameter, an import binding), so a shadowing
 * local is never mistaken for the module-level name. It never answers a type
 * question, because nothing outside the file is loaded. A census that needs
 * types or a second file builds a real program over the project instead.
 *
 * A change to how this kind of program must be built (a TypeScript upgrade
 * changing the host contract, say) is made here once. The guard in
 * `single-file-program.test.ts` refuses a `noResolve` program built anywhere else.
 */
import ts from "typescript";

/** Nothing is resolved or type-checked; the binder still runs over the root. */
const OPTIONS: ts.CompilerOptions = {
  noLib: true,
  noResolve: true,
  types: [],
  // A `.js` or `.mjs` root is read as well as a `.ts` one.
  allowJs: true,
  jsx: ts.JsxEmit.Preserve,
  target: ts.ScriptTarget.Latest,
};

export interface SingleFileProgram {
  source: ts.SourceFile;
  checker: ts.TypeChecker;
}

/**
 * Bind `text` as the only file of a program named `fileName`. A name ending in
 * `x` (`.tsx`, `.jsx`) parses with JSX; any other parses as plain TypeScript.
 */
export function singleFileProgram(fileName: string, text: string): SingleFileProgram {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    /x$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
  };
  const program = ts.createProgram({ rootNames: [fileName], options: OPTIONS, host });
  // A name TypeScript rewrites (`./a.ts`, `src\a.ts`) misses the host, and the
  // file would bind to nothing: a census over it would pass on an empty scan.
  if (program.getSourceFile(fileName) !== source) {
    throw new Error(`singleFileProgram: "${fileName}" is not a normalised file name; the program did not load it`);
  }
  return { source, checker: program.getTypeChecker() };
}

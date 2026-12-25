import { posix } from "node:path";

/**
 * The test files that `code`, the text of the repo-relative `file`, imports, as
 * sorted repo-relative paths: what the race harness
 * (`concurrency-lock-races.realdb.test.ts`) runs besides its own cases. Read
 * from the import statements, bare, named or dynamic, so a new form of import
 * is not a suite the guards stop seeing. Give it the text `stripComments`
 * returns, so a commented-out import does not count.
 */
export function importedTestFiles(file: string, code: string): string[] {
  const found = new Set<string>();
  for (const [, specifier] of code.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
    if (!/\.test(?:\.[cm]?[jt]sx?)?$/.test(specifier!)) continue;
    const target = specifier!.startsWith("@/") ? `src/${specifier!.slice(2)}` : posix.join(posix.dirname(file), specifier!);
    found.add(/\.test$/.test(target) ? `${target}.ts` : target);
  }
  return [...found].sort();
}

/**
 * Every test file that importing `file` runs: the ones it imports, the ones
 * those import, and so on down, sorted and without `file` itself. `read` gives a
 * repo-relative file's text as `stripComments` returns it. Each file is read
 * once, so suites that import each other end the walk.
 */
export function reachedTestFiles(file: string, read: (file: string) => string): string[] {
  const seen = new Set([file]);
  // A Set visits what is added to it while it is being walked.
  for (const next of seen) for (const target of importedTestFiles(next, read(next))) seen.add(target);
  seen.delete(file);
  return [...seen].sort();
}

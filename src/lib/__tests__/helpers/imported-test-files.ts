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

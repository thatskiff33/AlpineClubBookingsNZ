import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "./strip-comments";

export const APP_DIR = join(process.cwd(), "src", "app");
// Loose, for finding pages: `src/app/__tests__/token-link-pages-noindex.test.ts` holds the strict AST check for TOKEN_LINK_PATHS.
export const SAYS_NOINDEX = /\bindex:\s*false\b|\brobots:\s*[`'"][^`'"]*noindex/;

export function codeMatches(pattern: RegExp, source: string): boolean {
  return pattern.test(source) && pattern.test(stripComments(source));
}

export function* appRouteFiles() {
  for (const entry of readdirSync(APP_DIR, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/^(page|layout)\.tsx$/.test(entry.name)) continue;
    const segments = relative(APP_DIR, entry.parentPath)
      .split(/[\\/]/)
      .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment));
    const sample = segments.map((segment) => segment.replace(/^\[(?:\.\.\.)?(.+)\]$/, "a-$1"));
    yield {
      file: join(entry.parentPath, entry.name),
      route: `/${sample.join("/")}`,
      pattern: `/${segments.join("/")}`,
    };
  }
}

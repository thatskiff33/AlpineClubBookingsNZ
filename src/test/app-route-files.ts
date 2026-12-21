import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "@/lib/__tests__/support/strip-comments";

export const APP_DIR = join(process.cwd(), "src", "app");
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

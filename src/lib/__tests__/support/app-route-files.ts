import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

export const APP_DIR = join(process.cwd(), "src", "app");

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

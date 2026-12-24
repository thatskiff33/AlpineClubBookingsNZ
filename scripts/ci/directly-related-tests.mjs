#!/usr/bin/env node
// Used by `sekreton-related-tests.sh`: of the test files on stdin, one per
// line, prints those that are a changed file (the arguments) or import one
// directly, whether by static import, `import()` or type-only import. All
// paths are repo-relative; run from the checkout root.
import { readFileSync } from "node:fs";

import { moduleImports, resolveSpecifier } from "../../src/lib/__tests__/support/static-import-graph.ts";

const changed = new Set(process.argv.slice(2));
for (const test of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  const isDirect = changed.has(test) || moduleImports(test, readFileSync(test, "utf8"))
    .some(({ specifier }) => changed.has(resolveSpecifier(test, specifier)));
  if (isDirect) console.log(test);
}

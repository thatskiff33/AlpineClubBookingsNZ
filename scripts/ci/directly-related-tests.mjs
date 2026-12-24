#!/usr/bin/env node
// Used by `sekreton-related-tests.sh`: of the test files on stdin, one per
// line, prints those that are a changed file (the arguments) or import one
// directly: a static import, `import()`, a type-only import, or a Vitest call
// that loads the original module (`vi.importActual`, or a `vi.mock` that is
// not a factory taking no arguments). Vitest's list counts those calls too.
// All paths are repo-relative; run from the checkout root.
import { readFileSync } from "node:fs";

import { moduleImports, resolveSpecifier } from "../../src/lib/__tests__/support/static-import-graph.ts";

const LOADS_ORIGINAL =
  /\bvi\s*\.\s*(?:importActual\b[^"'`;]*|(?:mock|doMock)\(\s*)["'`]([^"'`]+)["'`](?!\s*,\s*(?:async\s*)?\(\s*\))/g;

const changed = new Set(process.argv.slice(2));

function importsAChangedFile(test) {
  const text = readFileSync(test, "utf8");
  const specifiers = [
    ...moduleImports(test, text).map(({ specifier }) => specifier),
    ...Array.from(text.matchAll(LOADS_ORIGINAL), ([, specifier]) => specifier),
  ];
  return specifiers.some((specifier) => changed.has(resolveSpecifier(test, specifier)));
}

for (const test of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  if (changed.has(test) || importsAChangedFile(test)) console.log(test);
}

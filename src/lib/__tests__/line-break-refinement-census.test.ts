/**
 * "No line breaks" has one definition, and no schema writes a second (#5484,
 * INV-SSOT-001).
 *
 * #5492 moved every request schema's own line-break check onto `noCrlf` in
 * `src/lib/zod-helpers.ts`. This census keeps it that way: it fails when a zod
 * refinement anywhere in production source tests for a carriage return or line
 * feed itself, whether inline, through a local helper, or through a helper in
 * another module under another name. Stripping line breaks (`.transform`, or a
 * `.replace` on the way to judging something else) is a different rule and
 * passes. How the scan decides, and what it cannot see, is in
 * `support/line-break-refinement-scan.ts`. The scan has its own, wider, idea of
 * a line break, and a case here holds it to everything `noCrlf` rejects.
 *
 * Run it by name (`pnpm run test:named`): it reads source from disk, so
 * `test:related` cannot select it from a diff.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  LINE_BREAK_REFINEMENT_HOME,
  namesLineBreak,
  scanLineBreakRefinements,
  type LineBreakRefinement,
  type SchemaSources,
} from "./support/line-break-refinement-scan";
import { productionSourceFiles, resolveSpecifier } from "./support/static-import-graph";
import { noCrlf } from "@/lib/zod-helpers";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = process.cwd();
const HOME = LINE_BREAK_REFINEMENT_HOME.file;
const ROUTE = "src/app/api/example/route.ts";
const RULES = "src/lib/text-rules.ts";

/** A fixture module, one argument per line, so line N is the Nth argument. */
const lines = (...source: string[]) => source.join("\n");

/** A fixture tree in memory, beside the real shared helper. Every module is `.ts`. */
function tree(modules: Record<string, string>): SchemaSources {
  const all: Record<string, string> = { [HOME]: readFileSync(path.join(ROOT, HOME), "utf8"), ...modules };
  return {
    files: Object.keys(modules),
    read: (file) => all[file]!,
    resolve(fromFile, specifier) {
      let base: string;
      if (specifier.startsWith("@/")) base = `src/${specifier.slice(2)}`;
      else if (specifier.startsWith(".")) base = path.posix.join(path.posix.dirname(fromFile), specifier);
      else return null;
      return `${base}.ts` in all ? `${base}.ts` : null;
    },
  };
}

/** One line per inline copy: the refinement, then the line-break literal it reads. */
function inlineCopies(found: LineBreakRefinement[]): string[] {
  return found.flatMap((site) =>
    site.copies.map((copy) => `${site.file}:${site.line} .${site.door}() reads ${copy.text} at ${copy.file}:${copy.line}`),
  );
}

const scan = (modules: Record<string, string>) => scanLineBreakRefinements(tree(modules));

describe("a refinement that tests for a line break itself is reported (#5484)", () => {
  it.each([
    {
      shape: "a regex inside a refine",
      schema: String.raw`z.string().refine((value) => !/[\r\n]/.test(value), "Name cannot contain line breaks");`,
      reads: String.raw`.refine() reads /[\r\n]/`,
    },
    {
      shape: "a string test inside a superRefine",
      schema: String.raw`z.object({ name: z.string() }).superRefine((row, ctx) => { if (row.name.includes("\n")) ctx.addIssue({ code: "custom", message: "One line" }); });`,
      reads: String.raw`.superRefine() reads "\n"`,
    },
    {
      shape: "a pattern handed to regex",
      schema: String.raw`z.string().regex(/^[^\r\n]*$/, "Name cannot contain line breaks");`,
      reads: String.raw`.regex() reads /^[^\r\n]*$/`,
    },
    {
      shape: "a zod 4 check",
      schema: String.raw`z.string().check((ctx) => { if (/\r|\n/.test(ctx.value)) ctx.issues.push({ code: "custom", message: "One line", input: ctx.value }); });`,
      reads: String.raw`.check() reads /\r|\n/`,
    },
    {
      shape: "a zod 4 check that is not the first one handed over",
      schema: String.raw`z.string().check(z.trim(), (ctx) => { if (ctx.value.includes("\n")) ctx.issues.push({ code: "custom", message: "One line", input: ctx.value }); });`,
      reads: String.raw`.check() reads "\n"`,
    },
    {
      shape: "a string format, whose predicate comes after its name",
      schema: String.raw`z.stringFormat("one-line", (value) => !/[\r\n]/.test(value));`,
      reads: String.raw`.stringFormat() reads /[\r\n]/`,
    },
    {
      shape: "a custom schema",
      schema: String.raw`z.custom<string>((value) => typeof value === "string" && value.indexOf("\r") < 0);`,
      reads: String.raw`.custom() reads "\r"`,
    },
    {
      shape: "a refine reached by its string key",
      schema: String.raw`z.string()["refine"]((value) => !value.includes("\r\n"), "One line");`,
      reads: String.raw`.refine() reads "\r\n"`,
    },
    {
      shape: "a wider idea of a line break, spelt in hex and Unicode",
      schema: String.raw`z.string().refine((value) => !/[\x0A\x0D\u2028\u2029]/.test(value));`,
      reads: String.raw`.refine() reads /[\x0A\x0D\u2028\u2029]/`,
    },
  ])("$shape", ({ schema, reads }) => {
    const found = scan({ [ROUTE]: lines(`import { z } from "zod";`, `export const schema = ${schema}`) });

    expect(inlineCopies(found)).toEqual([`${ROUTE}:2 ${reads} at ${ROUTE}:2`]);
  });

  it("follows a local helper passed by name, called inside the callback, or kept as a pattern constant", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`const singleLine = (value: string) => !/[\r\n]/.test(value);`,
        String.raw`function hasLineBreak(value: string) { return value.includes("\n"); }`,
        String.raw`const LINE_BREAK = /\r?\n/;`,
        `export const byName = z.string().refine(singleLine, "One line");`,
        `export const called = z.string().refine((value) => !hasLineBreak(value.trim()), "One line");`,
        `export const constant = z.string().refine((value) => !LINE_BREAK.test(value), "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([
      String.raw`${ROUTE}:5 .refine() reads /[\r\n]/ at ${ROUTE}:2`,
      String.raw`${ROUTE}:6 .refine() reads "\n" at ${ROUTE}:3`,
      String.raw`${ROUTE}:7 .refine() reads /\r?\n/ at ${ROUTE}:4`,
    ]);
  });

  it("follows a helper kept on an object, read as a member or destructured from it", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`const rules = { oneLine: (value: string) => !/[\r\n]/.test(value) };`,
        `const { oneLine: tidy } = rules;`,
        `export const member = z.string().refine(rules.oneLine, "One line");`,
        `export const destructured = z.string().refine(tidy, "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([
      String.raw`${ROUTE}:4 .refine() reads /[\r\n]/ at ${ROUTE}:2`,
      String.raw`${ROUTE}:5 .refine() reads /[\r\n]/ at ${ROUTE}:2`,
    ]);
  });

  it("follows the default a schema factory gives its predicate or pattern", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`function textField(message: string, isValid = (value: string) => !/[\r\n]/.test(value)) { return z.string().refine(isValid, message); }`,
        String.raw`function lineField({ message, pattern = /^[^\r\n]*$/ }: { message: string; pattern?: RegExp }) { return z.string().regex(pattern, message); }`,
        `export const schema = z.object({ name: textField("One line"), phone: lineField({ message: "One line" }) });`,
      ),
    });

    expect(inlineCopies(found)).toEqual([
      String.raw`${ROUTE}:2 .refine() reads /[\r\n]/ at ${ROUTE}:2`,
      String.raw`${ROUTE}:3 .regex() reads /^[^\r\n]*$/ at ${ROUTE}:3`,
    ]);
  });

  it("reports a local helper that only borrows the shared helper's name", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`const noCrlf = (value: string) => !/[\r\n]/.test(value);`,
        `export const schema = z.string().refine(noCrlf, "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([String.raw`${ROUTE}:3 .refine() reads /[\r\n]/ at ${ROUTE}:2`]);
  });

  it("follows a copy defined in another module and imported under a different name", () => {
    const found = scan({
      [RULES]: String.raw`export const oneLine = (value: string) => !/[\r\n]/.test(value);`,
      [ROUTE]: lines(
        `import { z } from "zod";`,
        `import { oneLine as tidy } from "@/lib/text-rules";`,
        `export const schema = z.string().refine(tidy, "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([String.raw`${ROUTE}:3 .refine() reads /[\r\n]/ at ${RULES}:1`]);
  });

  it("follows that copy through a barrel, a namespace import and a default export", () => {
    const found = scan({
      [RULES]: lines(
        String.raw`const check = (value: string) => !/[\r\n]/.test(value);`,
        `export { check as oneLine };`,
        String.raw`export default function singleLine(value: string) { return !value.includes("\n"); }`,
      ),
      "src/lib/rules/renamed.ts": `export { oneLine as noBreaks } from "../text-rules";`,
      "src/lib/rules/index.ts": `export * from "./renamed";`,
      [ROUTE]: lines(
        `import { z } from "zod";`,
        `import { noBreaks } from "@/lib/rules/index";`,
        `import * as rules from "@/lib/text-rules";`,
        `import byDefault from "@/lib/text-rules";`,
        `export const barrel = z.string().refine(noBreaks, "One line");`,
        `export const namespace = z.string().refine(rules.oneLine, "One line");`,
        `export const defaulted = z.string().refine(byDefault, "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([
      String.raw`${ROUTE}:5 .refine() reads /[\r\n]/ at ${RULES}:1`,
      String.raw`${ROUTE}:6 .refine() reads /[\r\n]/ at ${RULES}:1`,
      String.raw`${ROUTE}:7 .refine() reads "\n" at ${RULES}:3`,
    ]);
  });

  it("follows a whole module of rules that a barrel re-exports under one name", () => {
    const found = scan({
      [RULES]: String.raw`export const oneLine = (value: string) => !/[\r\n]/.test(value);`,
      "src/lib/rules/starred.ts": `export * as starred from "../text-rules";`,
      "src/lib/rules/index.ts": lines(
        `import * as named from "../text-rules";`,
        `export { named };`,
        `export * from "./starred";`,
      ),
      [ROUTE]: lines(
        `import { z } from "zod";`,
        `import { named, starred as rules } from "@/lib/rules/index";`,
        `export const viaImport = z.string().refine(named.oneLine, "One line");`,
        `export const viaExport = z.string().refine(rules.oneLine, "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([
      String.raw`${ROUTE}:3 .refine() reads /[\r\n]/ at ${RULES}:1`,
      String.raw`${ROUTE}:4 .refine() reads /[\r\n]/ at ${RULES}:1`,
    ]);
  });
});

describe("what is not a copy (#5484)", () => {
  it("passes the shared helper, under its own name, an alias, a re-export or inside a callback", () => {
    const found = scan({
      "src/lib/rules/index.ts": `export { noCrlf as singleLine } from "@/lib/zod-helpers";`,
      [ROUTE]: lines(
        `import { z } from "zod";`,
        `import { noCrlf, noCrlf as oneLine } from "@/lib/zod-helpers";`,
        `import { singleLine } from "@/lib/rules/index";`,
        `export const named = z.string().refine(noCrlf, "Phone number cannot contain line breaks");`,
        `export const aliased = z.string().refine(oneLine, { message: "legalName must be one line" });`,
        `export const reExported = z.string().refine(singleLine, "One line");`,
        `export const wrapped = z.object({ name: z.string() }).refine((row) => noCrlf(row.name), "One line");`,
      ),
    });

    expect(inlineCopies(found)).toEqual([]);
    expect(found.map((site) => [site.line, site.shared])).toEqual([[4, true], [5, true], [6, true], [7, true]]);
  });

  it("passes a transform that strips line breaks: rewriting is a different rule from rejecting", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`export const subject = z.string().max(200).transform((s) => s.replace(/[\r\n]/g, " "));`,
        String.raw`export const name = z.string().transform((s) => s.replaceAll("\n", " ").trim()).refine((s) => s.length >= 1, "Name cannot be empty");`,
      ),
    });

    expect(found).toEqual([]);
  });

  it("passes a refinement that folds line breaks on the way to judging something else", () => {
    const found = scan({
      [RULES]: lines(
        String.raw`const LINE_ENDINGS = /\r\n?/g;`,
        String.raw`const normalise = (value: string) => value.replace(LINE_ENDINGS, "\n").trim();`,
        `export const withinLimit = (value: string) => normalise(value).length <= 500;`,
      ),
      [ROUTE]: lines(
        `import { z } from "zod";`,
        `import { withinLimit } from "@/lib/text-rules";`,
        `export const schema = z.string().refine(withinLimit, "Too long");`,
      ),
    });

    expect(found).toEqual([]);
  });

  it("does not mistake a parameter for the module-level pattern it shadows", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`const pattern = /[\r\n]+/g;`,
        `export const strip = (value: string) => value.replace(pattern, " ");`,
        `export const schema = z.string().refine((pattern) => pattern.length > 0, "Required");`,
      ),
    });

    expect(found).toEqual([]);
  });

  it("reads values, not prose or types: a message, comment or type that names a line break is not a test for one", () => {
    const found = scan({
      [ROUTE]: lines(
        `import { z } from "zod";`,
        String.raw`// Rejects /[\r\n]/ so the value is safe in an email header.`,
        `export const schema = z.string().refine((value) => value !== "line breaks", "Cannot contain line breaks");`,
        String.raw`export const typed = z.string().refine((value: string | "\n") => value.length > 0, "Required");`,
      ),
    });

    expect(found).toEqual([]);
  });
});

describe("namesLineBreak", () => {
  it.each([
    ["a carriage return in a string", "a\rb"],
    ["a line feed in a string", "a\nb"],
    ["a Unicode line separator in a string", "a\u2028b"],
    ["a regex class", String.raw`/[\r\n]/`],
    ["a control escape", String.raw`/\cJ/`],
    ["a hex escape", String.raw`/\x0d/`],
    ["a braced code point", String.raw`/\u{000A}/u`],
    ["a regex source held in a string", String.raw`[\r\n]`],
  ])("sees %s", (_shape, text) => {
    expect(namesLineBreak(text)).toBe(true);
  });

  it.each([
    ["a tab", String.raw`/\t/`],
    ["an escaped backslash before an n", String.raw`/\\n/`],
    ["other whitespace", String.raw`/\s+/`],
    ["prose", "cannot contain line breaks"],
  ])("ignores %s", (_shape, text) => {
    expect(namesLineBreak(text)).toBe(false);
  });
});

describe("the scan's idea of a line break covers the shared helper's (#5484, INV-SSOT-004)", () => {
  // The scan keeps its own, wider, pattern for what a copy looks like. If
  // `noCrlf` is widened past it, a copy of only the new part would go unseen.
  it("recognises every character noCrlf rejects, written out or as a regex escape", () => {
    const rejected = Array.from({ length: 0x10000 }, (_, code) => code)
      .filter((code) => !noCrlf(String.fromCharCode(code)));
    const escaped = (code: number) => `\\u${code.toString(16).padStart(4, "0")}`;

    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected.filter((code) => !namesLineBreak(String.fromCharCode(code))).map(escaped)).toEqual([]);
    expect(rejected.filter((code) => !namesLineBreak(`/${escaped(code)}/`)).map(escaped)).toEqual([]);
  });
});

describe("production source passes noCrlf, never a copy of it (#5484, INV-SSOT-001)", () => {
  it("has no refinement that tests for a line break itself", () => {
    const found = scanLineBreakRefinements({
      files: productionSourceFiles(),
      read: (file) => readFileSync(path.join(ROOT, file), "utf8"),
      resolve: resolveSpecifier,
    });

    // The schemas #5492 moved onto the shared helper are found as its users, so
    // a walk that stopped following imports cannot pass by finding nothing.
    expect(found.filter((site) => site.shared).length).toBeGreaterThan(0);
    expect(
      inlineCopies(found),
      `Pass \`${LINE_BREAK_REFINEMENT_HOME.name}\` from ${HOME} to the refinement instead of testing for a line break `
        + "again, and keep the route's own message. A rewrite that strips line breaks is not reported. A refinement "
        + "that reads one for a different rule (counting the lines of a multi-line field, say) is: give it a "
        + "reasoned exemption here rather than hiding the literal. What counts is in "
        + "src/lib/__tests__/support/line-break-refinement-scan.ts.",
    ).toEqual([]);
  }, CENSUS_TIMEOUT_MS);
});

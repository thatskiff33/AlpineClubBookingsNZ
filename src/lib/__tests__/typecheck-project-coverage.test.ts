import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { User } from "next-auth";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import { configDefaults } from "vitest/config";
import {
  isProductionFile,
  isRatchetExcludedTestFile,
} from "../../../scripts/lib/file-size-budget";
import { escapeRegExp } from "@/lib/escape-regexp";
import { AST_CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * `pnpm run typecheck` runs three projects: `tsconfig.json` (the app),
 * `tsconfig.test.json` (Vitest tests) and `tsconfig.e2e.json` (the Playwright
 * suite, #2693). Between them they must read every tracked TypeScript file.
 * That was false before #2875: tests under `scripts/__tests__/` sat in neither
 * project, including the tests for the blocking file-size gate.
 *
 * Vitest's extension surface is wider than `.test.ts(x)`. This contract pins
 * the runner's actual default, asks TypeScript which files each project lists
 * as a root, and distinguishes two promises deliberately:
 *
 * - `.ts`, `.tsx`, `.mts` and `.cts` tests are statically typechecked in the
 *   test project and excluded from the app project;
 * - the JavaScript tests Vitest also collects are in NO project. `allowJs` is
 *   off everywhere (#2693); before that they were loaded with `checkJs: false`,
 *   which produced no diagnostics either, so nothing was lost — but the list
 *   is pinned below so a new JavaScript test cannot arrive unnoticed. The
 *   production-graph guard is the one place JavaScript is still followed, and
 *   only to resolve imports from every file covered by the size ratchet.
 *
 * "In a project" here means listed as a ROOT by that project's `include`, which
 * is what `parseJsonConfigFileContent` reports. A file another project reaches
 * through an import (several Vitest suites import `e2e/helpers/*`) is not owned
 * by it, and ownership is what this contract is about.
 */

const ROOT = process.cwd();
const VITEST_DEFAULT_INCLUDE = "**/*.{test,spec}.?(c|m)[jt]s?(x)";
const TYPESCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JAVASCRIPT_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);
const PROJECT_SUPPORTED_VITEST_EXTENSIONS = new Set([
  ...TYPESCRIPT_EXTENSIONS,
  ...JAVASCRIPT_EXTENSIONS,
]);

/**
 * Every JavaScript test Vitest collects, by name. Each is a suite for a
 * `scripts/**` tool that runs under a bare `node` in CI, so both the tool and
 * its test stay `.mjs`. They execute in Vitest and are typechecked by nobody —
 * which was already true under `allowJs: true, checkJs: false`. Adding a name
 * here is a deliberate act; the default for a new test is TypeScript.
 */
const JAVASCRIPT_VITEST_TESTS = [
  // #4466: suites for the bare-Node ESLint configuration and its .mjs rule.
  "scripts/eslint/accessibility.test.mjs",
  "scripts/eslint/fixture-import.test.mjs",
  "scripts/eslint/ratchet.test.mjs",
  // #4462: the frozen-clock lint rule, a bare-Node .mjs rule like the above.
  "scripts/eslint/test-clock.test.mjs",
  // #4467: the design-system control rules, a bare-Node .mjs rule like the above.
  "scripts/eslint/design-system.test.mjs",
  // #4462: the agent-rule hook dispatcher runs under bare `node` before every
  // Bash call an agent makes, so it and its suite stay JavaScript.
  "scripts/agent-hooks/agent-hooks.test.mjs",
  // #3254 split the dependency audit out of `verify` into its own job and its
  // own `.mjs` tool. Its suite tests that tool, so it stays JavaScript for the
  // same reason every other entry here does. It arrived on `main`, whose copy of
  // this contract has no such list, so nothing there asked for the entry.
  "scripts/ci/audit-dependencies.test.mjs",
  // #4425: the change-scope classifier the scoped required jobs run under
  // bare node, before any install; its suite stays JavaScript like e2e-scope's.
  "scripts/ci/change-scope.test.mjs",
  // #3843: the audit's MITIGATED verdict lives in its own `.mjs` module beside
  // the wrapper, and its suite is JavaScript for the same reason.
  "scripts/ci/dependency-mitigation.test.mjs",
  // #4364: the `.mjs` allowBuilds/lockfile gate runs with a bare `node` before
  // the install, so its suite stays JavaScript like the others here.
  "scripts/ci/check-action-pins.test.mjs",
  "scripts/ci/check-allow-builds.test.mjs",
  "scripts/ci/check-doc-index-integrity.test.mjs",
  "scripts/ci/check-image-pins.test.mjs",
  "scripts/ci/check-pr-body.test.mjs",
  // #4053 tests the PR-body gates' file input (`pr-body.mjs`), a `.mjs` tool.
  "scripts/ci/pr-body-file.test.mjs",
  "scripts/ci/check-pr-changelog-fragment.test.mjs",
  "scripts/ci/check-pr-concurrency-declaration.test.mjs",
  // #5379: the after-deploy step gate runs under bare node before install in
  // `verify`, like the changelog gate beside it.
  "scripts/ci/check-pr-deploy-fragment.test.mjs",
  // #4463: the plan-deviation and soft size gates run under bare node before
  // the install, like the two PR-body gates above.
  "scripts/ci/check-pr-plan-deviation.test.mjs",
  "scripts/ci/check-pr-size.test.mjs",
  "scripts/ci/check-prerendered-script-nonces.test.mjs",
  "scripts/ci/check-realdb-ran.test.mjs",
  // #5351: the suite of the bare-node tool that measures each real-database file cold and alone.
  "scripts/ci/realdb-cold-timings.test.mjs",
  // #5670: the suite of the bare-node tool that deals the real-database file list to shards.
  "scripts/ci/realdb-files.test.mjs",
  "scripts/ci/check-semgrep-coverage.test.mjs",
  "scripts/ci/check-website-prerender-manifest.test.mjs",
  "scripts/ci/check-website-render-modes.test.mjs",
  "scripts/ci/check-workflow-suite-checkout-depth.test.mjs",
  // #4397: the E2E scope and shard helpers run under bare node in CI, so
  // their suites stay JavaScript under the same convention.
  "scripts/ci/e2e-scope.test.mjs",
  "scripts/ci/e2e-spec-shard.test.mjs",
  // #3721: the suite of the `.mjs` hand-sync description tool, which runs
  // before any install alongside the renderer it extends.
  "scripts/ci/epic-sync-body.test.mjs",
  "scripts/ci/filter-suppressed-sarif.test.mjs",
  "scripts/ci/render-epic-sync-pr-body.test.mjs",
  "scripts/ci/require-test-shards.test.mjs",
  // #3513: the fast-census runner is a bare-node `.mjs` tool; its own suite
  // deliberately remains JavaScript under the same convention.
  "scripts/ci/run-fast-censuses.test.mjs",
  // #5196: the budget-gate wrapper is a bare-node `.mjs` tool run by CI before
  // dependencies matter; its own suite stays JavaScript under the same convention.
  "scripts/ci/run-budget-gate.test.mjs",
  "scripts/ci/server-only-boundary-selftest.test.mjs",
  "scripts/ci/wait-for-run-artifacts.test.mjs",
  // ALP-4 (#4024): the fragility audit is a set of bare-node `.mjs` tools;
  // their shared suite stays JavaScript under the same convention.
  "scripts/audit/fragility.test.mjs",
  // #5214: the bare-node docs link check and the Markdown link patterns it
  // shares with the `.mjs` changelog compiler; their suites stay JavaScript
  // beside the compiler's.
  "scripts/check-doc-links.test.mjs",
  "scripts/issue-thread.test.mjs",
  // #4452: `lanes:stale` is a read-only `.mjs` tool run with bare node; its
  // suite stays JavaScript like the other script suites here.
  "scripts/lanes-stale.test.mjs",
  // ALP-586: pins that the `.mjs` release tool and the `.mjs` docs link check
  // share one heading-anchor rule. It imports both bare-node tools, whose export
  // surfaces (cut-release.mjs alone has 17) other lanes change, so it stays
  // JavaScript beside their suites rather than needing a declaration for each.
  "scripts/lib/github-heading-anchor.test.mjs",
  // #5379: the after-deploy fragment format, read by that gate and `release:cut`.
  "scripts/lib/deploy-fragments.test.mjs",
  "scripts/lib/markdown-links.test.mjs",
  // ALP-1029: the moved-invariant rules `docs:indexcheck` runs under bare
  // node; the suite also drives that `.mjs` check, like its own suite does.
  "scripts/lib/invariant-moves.test.mjs",
  "scripts/release/compile-changelog.test.mjs",
  // #4465: `release:cut` drives the `.mjs` compiler under bare node, so its
  // suite stays JavaScript beside the compiler's.
  "scripts/release/cut-release.test.mjs",
  // #4983: the notes stub and the upgrade-guide fold run for `release:cut`
  // under bare node, and these suites drive them beside `cut-release.mjs`'s,
  // so they stay JavaScript beside the other release suites.
  "scripts/release/release-notes.test.mjs",
  "scripts/release/upgrade-docs.test.mjs",
  // #3673: the `.mjs` worktree-removal tool's own suite; it stays JavaScript
  // for the same reason as the stale-containers and issue-thread suites.
  "scripts/remove-worktree.test.mjs",
  "scripts/run-named-tests.test.mjs",
  "scripts/stale-containers.test.mjs",
  // #4464: the generated status board is a read-only `.mjs` tool run with bare
  // node by a scheduled workflow; its suite stays JavaScript like lanes-stale's.
  "scripts/status-board.test.mjs",
];

/**
 * JavaScript modules a TypeScript test imports. With `allowJs` off, TypeScript
 * resolves each import to the sibling declaration file named here instead of
 * reading the JavaScript, so a missing sibling is an implicit-`any` import
 * error and a stale one is a lie about the module's surface. Each pair is
 * pinned so the declaration cannot quietly become the only half that exists.
 */
const DECLARED_JAVASCRIPT_MODULES = [
  {
    module: "eslint.config.mjs",
    declaration: "eslint.config.d.mts",
    load: () => import("../../../eslint.config.mjs"),
  },
  {
    module: "load/lib/contention-invariant.js",
    declaration: "load/lib/contention-invariant.d.ts",
    load: () => import("../../../load/lib/contention-invariant.js"),
  },
  {
    module: "load/lib/stay-window.js",
    declaration: "load/lib/stay-window.d.ts",
    load: () => import("../../../load/lib/stay-window.js"),
  },
  {
    module: "load/lib/target-guard.js",
    declaration: "load/lib/target-guard.d.ts",
    load: () => import("../../../load/lib/target-guard.js"),
  },
  {
    module: "load/lib/volume-users.js",
    declaration: "load/lib/volume-users.d.ts",
    load: () => import("../../../load/lib/volume-users.js"),
  },
  {
    module: "load/stripe-stub/server.mjs",
    declaration: "load/stripe-stub/server.d.mts",
    load: () => import("../../../load/stripe-stub/server.mjs"),
  },
  {
    module: "scripts/ci/check-allow-builds.mjs",
    declaration: "scripts/ci/check-allow-builds.d.mts",
    load: () => import("../../../scripts/ci/check-allow-builds.mjs"),
  },
  {
    module: "scripts/ci/check-workflow-suite-checkout-depth.mjs",
    declaration: "scripts/ci/check-workflow-suite-checkout-depth.d.mts",
    load: () => import("../../../scripts/ci/check-workflow-suite-checkout-depth.mjs"),
  },
  {
    module: "scripts/ci/resolve-main-push-base.mjs",
    declaration: "scripts/ci/resolve-main-push-base.d.mts",
    load: () => import("../../../scripts/ci/resolve-main-push-base.mjs"),
  },
  {
    module: "scripts/ci/server-only-boundary-selftest.mjs",
    declaration: "scripts/ci/server-only-boundary-selftest.d.mts",
    load: () => import("../../../scripts/ci/server-only-boundary-selftest.mjs"),
  },
  {
    module: "scripts/ci/playwright-results-file.mjs",
    declaration: "scripts/ci/playwright-results-file.d.mts",
    load: () => import("../../../scripts/ci/playwright-results-file.mjs"),
  },
  {
    // #5611: the legacy route's runtime proof; its tables and checks are run
    // locally by legacy-route-cookies-static.test.ts.
    module: "scripts/ci/legacy-route-caddy-proof.mjs",
    declaration: "scripts/ci/legacy-route-caddy-proof.d.mts",
    load: () => import("../../../scripts/ci/legacy-route-caddy-proof.mjs"),
  },
  {
    module: "scripts/ci/summarise-playwright-flaky.mjs",
    declaration: "scripts/ci/summarise-playwright-flaky.d.mts",
    load: () => import("../../../scripts/ci/summarise-playwright-flaky.mjs"),
  },
  {
    module: "scripts/lib/deploy-fragments.mjs",
    declaration: "scripts/lib/deploy-fragments.d.mts",
    load: () => import("../../../scripts/lib/deploy-fragments.mjs"),
  },
  {
    module: "scripts/lib/budget-base-ref.mjs",
    declaration: "scripts/lib/budget-base-ref.d.mts",
    load: () => import("../../../scripts/lib/budget-base-ref.mjs"),
  },
  {
    module: "scripts/release/fragment-links.mjs",
    declaration: "scripts/release/fragment-links.d.mts",
    load: () => import("../../../scripts/release/fragment-links.mjs"),
  },
  {
    module: "scripts/release/upgrade-docs.mjs",
    declaration: "scripts/release/upgrade-docs.d.mts",
    load: () => import("../../../scripts/release/upgrade-docs.mjs"),
  },
  {
    module: "scripts/sync-user-guide-wiki.mjs",
    declaration: "scripts/sync-user-guide-wiki.d.mts",
    load: () => import("../../../scripts/sync-user-guide-wiki.mjs"),
  },
] as const;

/**
 * The runtime export names a declaration file promises: every
 * `export declare const|function NAME`, plus `default` when it has one.
 * `export type` and `export interface` are type-only and have no runtime
 * counterpart, so they are skipped. Any OTHER `export` form (`export { … }`
 * lists, `export declare let|class`, `export * from`) is refused rather than
 * silently ignored — the #3280 delta review appended each of those to a
 * declaration and this parser passed every one, promising names the module
 * never had. Failing closed keeps "exactly" true: add the form here when a
 * declaration genuinely needs it.
 */
function declaredRuntimeExports(declaration: string): string[] {
  const source = readFileSync(path.join(ROOT, declaration), "utf8");
  const unsupported = [
    ...source.matchAll(
      /^export (?!declare (?:const|function) |type |interface |default )(.*)$/gm,
    ),
  ].map((match) => match[0].trim());
  if (unsupported.length > 0) {
    throw new Error(
      `${declaration} uses export forms this parity check does not read, so it ` +
        `cannot say what the module promises: ${unsupported.join(" | ")}. Write ` +
        `\`export declare const|function NAME\` (or \`export default\`), or teach ` +
        `declaredRuntimeExports the form.`,
    );
  }
  const names = [
    ...source.matchAll(/^export declare (?:const|function) ([A-Za-z_$][\w$]*)/gm),
  ].map((match) => match[1]);
  if (/^export default /m.test(source)) names.push("default");
  return names.sort();
}

type ProjectCoverage = {
  files: Set<string>;
  options: ts.CompilerOptions;
  projectReferences: readonly ts.ProjectReference[] | undefined;
};

function repoRelative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

/** Repo-relative root paths TypeScript resolves for a project, exactly as tsc would. */
function projectCoverage(configName: string): ProjectCoverage {
  const configPath = path.join(ROOT, configName);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  expect(read.error, `${configName} should parse`).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    ROOT,
    undefined,
    configPath,
  );
  expect(
    parsed.errors,
    `${configName} should resolve without config errors`,
  ).toEqual([]);
  return {
    files: new Set(parsed.fileNames.map(repoRelative)),
    options: parsed.options,
    projectReferences: parsed.projectReferences,
  };
}

/** Tracked files only — `git add` a new file before trusting a local run. */
function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

/**
 * The Docker build context's exclusions, read from `.dockerignore` itself
 * (#5675). Patterns are anchored at the repository root and a directory's
 * exclusion covers everything under it; `*` and `?` stay inside one path
 * segment, `**` crosses segments (`**` plus a slash stands for zero or more
 * directories, so a pattern such as `**` plus `/foo` also matches a root `foo`),
 * and a later `!` line re-includes. That is the subset of Docker's rules this
 * file uses; a pattern outside it, including one that starts with a dot and a
 * slash, throws so the reader cannot quietly stop matching.
 * `source` is `.dockerignore`'s text, a parameter so the reader can be tested.
 */
function dockerIgnoreMatcher(
  source = readFileSync(path.join(ROOT, ".dockerignore"), "utf8"),
): (file: string) => boolean {
  const rules = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!");
      const pattern = (negated ? line.slice(1) : line).replace(/^\/+|\/+$/g, "");
      if (/[\\[\]{}()+^$|]/.test(pattern) || pattern.startsWith("./")) {
        throw new Error(`.dockerignore pattern outside the supported subset: ${line}`);
      }
      // Every literal run goes through the one escaper (INV-SSOT); only `*` and `?` become wildcards.
      const segment = (part: string) =>
        part
          .split(/([*?])/)
          .map((piece) => (piece === "*" ? "[^/]*" : piece === "?" ? "[^/]" : escapeRegExp(piece)))
          .join("");
      const regexSource = pattern
        .split("**/")
        .map((chunk) => chunk.split("**").map(segment).join(".*"))
        .join("(?:.*/)?");
      return { negated, regex: new RegExp(`^${regexSource}$`) };
    });
  return (file) => {
    const parts = file.split("/");
    let excluded = false;
    for (const { negated, regex } of rules) {
      // The file itself, or any directory above it, matching excludes it.
      const hit = parts.some((_, index) => regex.test(parts.slice(0, index + 1).join("/")));
      if (hit) excluded = !negated;
    }
    return excluded;
  };
}

function isVitestTestFile(file: string): boolean {
  return /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(file);
}

/**
 * The only TypeScript files allowed outside every project. Semgrep fixtures
 * are deliberately broken sample code whose only reader is Semgrep's `--test`
 * runner; making them typecheck would stop them being useful fixtures (#2686).
 */
const EXEMPT = new Set([
  ".semgrep/tests/acb-client-server-boundary.tsx",
  ".semgrep/tests/acb-unsafe-raw-sql.ts",
]);

describe("typecheck project coverage", () => {
  const app = projectCoverage("tsconfig.json");
  const test = projectCoverage("tsconfig.test.json");
  const e2e = projectCoverage("tsconfig.e2e.json");
  const projects = [
    ["tsconfig.json", app],
    ["tsconfig.test.json", test],
    ["tsconfig.e2e.json", e2e],
  ] as const;
  const tracked = trackedFiles();
  const trackedTypeScript = tracked.filter((file) =>
    /\.(ts|tsx|mts|cts)$/.test(file),
  );
  const vitestTests = tracked.filter(
    (file) =>
      isVitestTestFile(file) &&
      !file.startsWith("e2e/") &&
      !file.includes("/.claude/"),
  );

  it("pins the Vitest default test/spec extension contract", () => {
    expect(configDefaults.include).toEqual([VITEST_DEFAULT_INCLUDE]);
    const extensionsMatchedByThatGlob = [
      ".js",
      ".jsx",
      ".cjs",
      ".cjsx",
      ".mjs",
      ".mjsx",
      ".ts",
      ".tsx",
      ".cts",
      ".ctsx",
      ".mts",
      ".mtsx",
    ];
    for (const extension of extensionsMatchedByThatGlob) {
      expect(isVitestTestFile(`scripts/example.test${extension}`)).toBe(true);
      expect(isVitestTestFile(`src/example.spec${extension}`)).toBe(true);
    }
  });

  it("reads every tracked TypeScript file in exactly one project", () => {
    const uncovered = trackedTypeScript.filter(
      (file) =>
        !EXEMPT.has(file) &&
        !app.files.has(file) &&
        !test.files.has(file) &&
        !e2e.files.has(file),
    );
    expect(
      uncovered,
      "these tracked TypeScript files are in no tsconfig project, so `pnpm run typecheck` never reads them",
    ).toEqual([]);

    const shared = trackedTypeScript.filter(
      (file) =>
        [app, test, e2e].filter((project) => project.files.has(file)).length >
        1,
    );
    expect(
      shared,
      "these files are roots of more than one project; ownership must be explicit and non-overlapping",
    ).toEqual([]);
  });

  it("turns allowJs off in every project", () => {
    for (const [name, project] of projects) {
      expect(project.options.allowJs ?? false, `${name} allowJs`).toBe(false);
      expect(project.options.checkJs ?? false, `${name} checkJs`).toBe(false);
    }
  });

  // #2802: after programme #2694, ONE line in tsconfig.json is the whole
  // enforcement of 1,089 fixes across five stages — and turning it off can only
  // REMOVE diagnostics, so the flip is invisible. `typecheck`, the unit suite,
  // knip, the build and every required check stay green. The ratchet this
  // replaced was itself guarded by a script, a unit test, a workflow step and a
  // contract pinning that step; the compiler option arrived guarded by nothing.
  //
  // The realistic way it reverts is not malice: a later lane meets a wall of
  // diagnostics, sees `false` one file away in tsconfig.test.json with a
  // fully-reasoned comment beside it, and copies the pattern up. This is what
  // makes that a red test instead of a silent regression.
  it("keeps noUncheckedIndexedAccess on for application code and the Playwright suite, and off only where #3363 says", () => {
    expect(
      app.options.noUncheckedIndexedAccess,
      "tsconfig.json must keep noUncheckedIndexedAccess ON — it is the entire enforcement of programme #2694, and switching it off only removes diagnostics, so nothing else in this repository would notice",
    ).toBe(true);

    // #3363 cleared the Playwright project's diagnostics and removed its
    // override, so it inherits ON; a `false` reappearing there would be the
    // same invisible revert as in tsconfig.json.
    expect(
      e2e.options.noUncheckedIndexedAccess,
      "tsconfig.e2e.json inherits noUncheckedIndexedAccess ON since #3363; turning it back off only removes diagnostics and nothing else would notice",
    ).toBe(true);

    // The unit-test project is off deliberately, not by omission, and #3363
    // owns the measurement and the decision. Pinned so that turning it ON is
    // also a decision somebody makes on purpose: it would put thousands of
    // pre-existing diagnostics into `pnpm run typecheck` at once.
    expect(
      test.options.noUncheckedIndexedAccess,
      "tsconfig.test.json opts out of noUncheckedIndexedAccess on purpose (#2802, measured in #3363); change it there and here together",
    ).toBe(false);
  });

  it("puts every supported TypeScript Vitest extension in the test project only", () => {
    const testFiles = vitestTests.filter((file) =>
      TYPESCRIPT_EXTENSIONS.has(path.extname(file)),
    );
    expect(testFiles.length).toBeGreaterThan(1000);
    for (const file of testFiles) {
      expect(
        test.files.has(file),
        `${file} should be in tsconfig.test.json`,
      ).toBe(true);
      expect(
        app.files.has(file),
        `${file} should stay out of tsconfig.json`,
      ).toBe(false);
      expect(
        e2e.files.has(file),
        `${file} should stay out of tsconfig.e2e.json`,
      ).toBe(false);
    }
  });

  // A whole TypeScript program over every production root: 29s alone under
  // `--coverage` on a 2-CPU sandbox, and over 30s on main's coverage shards.
  // Built once and shared by the cases below.
  let moduleGraph: ts.Program | undefined;
  let fullAppGraph: ts.Program | undefined;
  const appModuleGraph = (): ts.Program => {
    if (moduleGraph !== undefined) return moduleGraph;
    const productionRoots = tracked
      .filter(isProductionFile)
      .map((file) => path.join(ROOT, file));
    expect(productionRoots.length).toBeGreaterThan(1000);

    // This Program is a module-reachability guard, not an additional
    // typechecking claim. `allowJs` lets it follow every JS-family extension
    // accepted by the ratchet; `checkJs: false` keeps that explicit. It is the
    // only place JavaScript is loaded into a TypeScript program at all, and
    // the projects themselves never do (asserted above).
    const graphOptions: ts.CompilerOptions = {
      ...app.options,
      allowJs: true,
      checkJs: false,
    };
    expect(graphOptions.allowJs).toBe(true);
    expect(graphOptions.checkJs).toBe(false);

    moduleGraph = ts.createProgram({
      rootNames: productionRoots,
      options: graphOptions,
      projectReferences: app.projectReferences,
    });
    return moduleGraph;
  };
  // The same graph widened to every root `tsconfig.json` lists (`scripts/`,
  // `prisma/`, root files), which the size ratchet's `src/` roots leave out.
  // `oldProgram` reuses the parsed files, so this costs a fraction of the first.
  const wholeAppGraph = (): ts.Program => {
    if (fullAppGraph !== undefined) return fullAppGraph;
    const first = appModuleGraph();
    fullAppGraph = ts.createProgram({
      rootNames: [
        ...new Set([
          ...first.getRootFileNames(),
          ...[...app.files].map((file) => path.join(ROOT, file)),
        ]),
      ],
      options: first.getCompilerOptions(),
      projectReferences: app.projectReferences,
      oldProgram: first,
    });
    return fullAppGraph;
  };

  // `skipLibCheck` hides the TS2717 a second, conflicting copy in a `.d.ts`
  // causes, and file load order then picks the winner. `next-auth` re-exports
  // the `@auth/core` interfaces, so augmenting either name is the same type.
  it("declares each NextAuth session, user and token interface exactly once", () => {
    // Checked by `pnpm run typecheck`: Auth.js alone leaves `id` optional.
    expectTypeOf<User["id"]>().toEqualTypeOf<string>();
    const owners = new Map<string, string[]>([
      ["next-auth:Session", []],
      ["next-auth:User", []],
      ["next-auth/jwt:JWT", []],
    ]);
    for (const source of wholeAppGraph().getSourceFiles()) {
      const file = repoRelative(source.fileName);
      if (!app.files.has(file)) continue;
      for (const statement of source.statements) {
        if (!ts.isModuleDeclaration(statement)) continue;
        if (!ts.isStringLiteral(statement.name)) continue;
        if (!statement.body || !ts.isModuleBlock(statement.body)) continue;
        const moduleName = statement.name.text
          .replace(/^@auth\/core\/types$/, "next-auth")
          .replace(/^@auth\/core\/jwt$/, "next-auth/jwt");
        for (const member of statement.body.statements) {
          if (!ts.isInterfaceDeclaration(member)) continue;
          owners.get(`${moduleName}:${member.name.text}`)?.push(file);
        }
      }
    }
    for (const [name, files] of owners) {
      expect.soft(files, `${name}: ${files.join(", ")}`).toHaveLength(1);
    }
  }, AST_CENSUS_TIMEOUT_MS);

  it("keeps ratchet-excluded test paths out of the production source graph", () => {
    const importedTestPaths = appModuleGraph()
      .getSourceFiles()
      .map((sourceFile) => repoRelative(sourceFile.fileName))
      .filter(isRatchetExcludedTestFile)
      .sort();

    expect(
      importedTestPaths,
      "production app roots import these test-path modules, but the file-size ratchet excludes them from production debt",
    ).toEqual([]);
  }, AST_CENSUS_TIMEOUT_MS);

  // #5675: the E2E test image's `next build` skips Next's own type check, so
  // the required `Typecheck` and `Production build` jobs, which run in a full
  // checkout, are the only place the app project's types are checked before a
  // merge. The Docker build context leaves paths out (`.dockerignore`), and an
  // app file that needs one of them type checks in the checkout and fails in the
  // image build (#4466 was exactly this). So the app program may hold no tracked
  // file, root or imported, under a path the context excludes.
  it("keeps every file of the app project's program inside the Docker build context", () => {
    const excluded = dockerIgnoreMatcher();
    const trackedSet = new Set(tracked);
    const outside = wholeAppGraph()
      .getSourceFiles()
      .map((sourceFile) => repoRelative(sourceFile.fileName))
      // Generated or installed files (`.next/types`, `node_modules`) are not
      // tracked, and the build produces its own inside the context.
      .filter((file) => trackedSet.has(file) && excluded(file))
      .sort();

    expect(
      outside,
      "these files are in the app project's program but the Docker build context excludes them, so the type check the test image skips would fail there (#4466)",
    ).toEqual([]);
    // The reader is not vacuous: it excludes what `.dockerignore` names today.
    expect(excluded("e2e/helpers/modules.ts")).toBe(true);
    expect(excluded("playwright.config.ts")).toBe(true);
    expect(excluded("scripts/e2e-contracts/axe.ts")).toBe(true);
    expect(excluded(".env.local")).toBe(true);
    expect(excluded(".env.example")).toBe(false);
    expect(excluded("src/lib/club-time.ts")).toBe(false);
    // `**/` is zero or more directories, so a root name is excluded too; a longer name is not.
    const anywhere = dockerIgnoreMatcher("**/fixtures\n");
    for (const file of ["fixtures/a.ts", "a/fixtures/b.ts", "a/b/fixtures"]) expect(anywhere(file), file).toBe(true);
    for (const file of ["fixtures-extra/a.ts", "a/myfixtures/b.ts", "src/lib/a.ts"]) expect(anywhere(file), file).toBe(false);
    // A leading `./` is not cleaned the way Docker cleans it, so it is refused rather than silently never matching.
    expect(() => dockerIgnoreMatcher("./e2e\n")).toThrow(/outside the supported subset/);
  }, AST_CENSUS_TIMEOUT_MS);

  it("names every JavaScript Vitest test, and keeps each out of every project", () => {
    const javaScriptTests = vitestTests
      .filter((file) => JAVASCRIPT_EXTENSIONS.has(path.extname(file)))
      .sort();
    expect(
      javaScriptTests,
      "Vitest collects a JavaScript test this contract does not name. Write the new test in TypeScript so it is typechecked; a `.mjs` tool's own suite that must stay JavaScript is added to JAVASCRIPT_VITEST_TESTS deliberately.",
    ).toEqual([...JAVASCRIPT_VITEST_TESTS].sort());
    for (const file of javaScriptTests) {
      for (const [name, project] of projects) {
        expect(
          project.files.has(file),
          `${file} should not be a root of ${name}`,
        ).toBe(false);
      }
    }
  });

  it("pairs every JavaScript module a TypeScript test imports with a sibling declaration", () => {
    for (const { module, declaration } of DECLARED_JAVASCRIPT_MODULES) {
      expect(existsSync(path.join(ROOT, module)), `${module} exists`).toBe(
        true,
      );
      expect(
        existsSync(path.join(ROOT, declaration)),
        `${declaration} exists`,
      ).toBe(true);
      expect(
        app.files.has(declaration),
        `${declaration} is typechecked by tsconfig.json`,
      ).toBe(true);
    }
  });

  // Isolated on Windows 11: 2,471 ms here; 4,800 ms under load against the 5,000 ms default (#3684).
  it("declares exactly the runtime exports each JavaScript module has", async () => {
    // A declaration is a promise about a module TypeScript never reads. A name
    // the module gained is unreachable until declared; a name it lost arrives as
    // `undefined`. Comparing the two lists makes both a failure here rather than
    // a surprise in whichever suite imports the name.
    for (const { module, declaration, load } of DECLARED_JAVASCRIPT_MODULES) {
      const runtime = Object.keys(await load()).sort();
      expect(
        declaredRuntimeExports(declaration),
        `${declaration} must declare exactly the exports of ${module}`,
      ).toEqual(runtime);
    }
  }, 30_000);

  it("refuses a Vitest-collected extension that TypeScript cannot load", () => {
    const unsupported = vitestTests.filter(
      (file) => !PROJECT_SUPPORTED_VITEST_EXTENSIONS.has(path.extname(file)),
    );
    expect(
      unsupported,
      "Vitest collects these files, but no TypeScript project can load their compound JSX extension. Rename them to .tsx/.jsx or another supported extension.",
    ).toEqual([]);
  });

  it("gives the Playwright suite tsconfig.e2e.json and nothing else", () => {
    // #4466: the axe fixture's contract suite (scripts/e2e-contracts) is
    // Playwright too, and the Docker build context leaves it out with e2e/.
    const isPlaywrightRoot = (file: string) =>
      file.startsWith("e2e/") || file.startsWith("scripts/e2e-contracts/") || file === "playwright.config.ts";
    const playwright = trackedTypeScript.filter(isPlaywrightRoot);
    expect(playwright.length).toBeGreaterThan(50);
    expect(playwright).toContain("playwright.config.ts");
    for (const file of playwright) {
      expect(e2e.files.has(file), `${file} is owned by tsconfig.e2e.json`).toBe(
        true,
      );
      expect(app.files.has(file), `${file} is out of tsconfig.json`).toBe(false);
      expect(test.files.has(file), `${file} is not a Vitest test`).toBe(false);
    }
    // And only that: the e2e project reaches application code through imports,
    // never by listing it.
    const strays = [...e2e.files].filter((file) => !isPlaywrightRoot(file));
    expect(strays, "tsconfig.e2e.json lists non-Playwright roots").toEqual([]);
    expect(e2e.options.types).toEqual(["node"]);
  });

  it("owns the Vitest config and setup files in the test project", () => {
    for (const file of [
      "vitest.config.mts",
      "vitest.setup.ts",
      "vitest.clock-setup.ts",
      "vitest.global-setup.ts",
    ]) {
      expect(test.files.has(file), `${file} is a test-project root`).toBe(true);
      expect(app.files.has(file), `${file} is out of tsconfig.json`).toBe(false);
    }
  });

  it("covers scripts/__tests__ specifically, which is the #2875 hole", () => {
    const scriptTests = trackedTypeScript.filter(
      (file) => file.startsWith("scripts/") && file.includes("/__tests__/"),
    );
    expect(scriptTests.length).toBeGreaterThan(0);
    for (const file of scriptTests) expect(test.files.has(file)).toBe(true);
  });

  it("is not vacuous: every project resolves a substantial file set", () => {
    expect(trackedTypeScript.length).toBeGreaterThan(3000);
    expect(app.files.size).toBeGreaterThan(1000);
    expect(test.files.size).toBeGreaterThan(1000);
    expect(e2e.files.size).toBeGreaterThan(50);
  });
});

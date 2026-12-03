import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { SKIP_BUILD_TYPECHECK_ENV_VAR, SKIP_BUILD_TYPECHECK_ON } from "../../src/lib/skip-build-typecheck";
import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";

/*
  #5675 step 3. The E2E test image's `next build` skips Next's own type check,
  through the Dockerfile's `SKIP_BUILD_TYPECHECK` build argument, because the
  required `Typecheck` and `Production build` jobs already check the same types
  on every pull request. Both directions are pinned here: the two test-image
  builds set the argument, and nothing that ships (the published image, the
  image security gate, the rollover proof, `Production build`, a local or
  deployment build) does, while the Dockerfile's default stays off. The
  behaviour of `next.config.ts` for each value is in
  `src/lib/__tests__/next-config-skip-typecheck.test.ts`. `.github/workflows/e2e.yml`'s
  step order and push-only conditions are pinned in `require-test-shards.test.mjs`.

  The value is exactly `1`. It is stated once, in
  `src/lib/skip-build-typecheck.ts`, and the lines below are built from it.
*/

const root = path.resolve(import.meta.dirname, "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const NAME = SKIP_BUILD_TYPECHECK_ENV_VAR;
const ARG_LINE = `${NAME}=${SKIP_BUILD_TYPECHECK_ON}`;

/** A step of a workflow job, as far as these tests read it. */
type Step = { name?: string; if?: string; uses?: string; run?: string; shell?: string; "continue-on-error"?: string; env?: Record<string, string>; with?: Record<string, string> };

const stepsOf = (workflow: string, job: string): Step[] => {
  const steps = parseWorkflowYaml(read(workflow)).jobs[job]?.steps;
  if (steps === undefined) throw new Error(`${workflow} has no job "${job}" with steps`);
  return steps as Step[];
};

/** The text with every full-line comment removed: what a runner or `docker build` actually reads. */
const withoutComments = (source: string) =>
  source
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

const occurrences = (source: string) => source.split(NAME).length - 1;

describe("e2e.yml's two test-image builds set the skip, with identical arguments (#5675)", () => {
  const steps = stepsOf(".github/workflows/e2e.yml", "e2e-image");
  const builds = steps.filter((step) => step.uses?.startsWith("docker/build-push-action@"));

  it("has exactly the two builds: the one that loads the image, and the push-only export of its layer cache", () => {
    expect(builds.map((step) => step.name)).toEqual(["Build app image", "Export the layer cache"]);
  });

  it("passes SKIP_BUILD_TYPECHECK=1 to both", () => {
    // MUTATION: removing the argument from either build fails here.
    for (const build of builds) {
      const lines = (build.with?.["build-args"] ?? "").split("\n").map((line) => line.trim());
      expect(lines, build.name).toContain(ARG_LINE);
      // The value is exactly the one the Dockerfile and next.config.ts compare against, never a truthy word.
      expect(lines.filter((line) => line.startsWith(`${NAME}=`)), build.name).toEqual([ARG_LINE]);
    }
  });

  it("gives the export the build's own arguments, or the export would rebuild the `next build` layer", () => {
    // MUTATION: changing one build's arguments, or adding one to only one build, fails here.
    expect(builds[1]?.with?.["build-args"]).toBe(builds[0]?.with?.["build-args"]);
  });

  it("carries nothing between runs but the Docker layer cache: no actions/cache step, no script that seeds a cache mount", () => {
    expect(steps.filter((step) => step.uses?.startsWith("actions/cache"))).toEqual([]);
    expect(withoutComments(read(".github/workflows/e2e.yml"))).not.toMatch(/next-build-cache|tsbuildinfo|e2e-tsbuildinfo-|e2e-next-build-/);
  });

  it("states the argument only in those two builds", () => {
    expect(occurrences(withoutComments(read(".github/workflows/e2e.yml")))).toBe(2);
  });
});

describe("the Dockerfile declares the argument off, directly before the build step (#5675)", () => {
  const source = read("Dockerfile");
  // Instructions only: comments dropped, `\` continuations joined, one entry per instruction.
  const instructions = withoutComments(source)
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter(Boolean);
  const declaration = instructions.indexOf(`ARG ${NAME}=""`);

  it("has the one declaration, with an empty default", () => {
    // MUTATION: a default of `1` (or any other value) fails here.
    expect(declaration).toBeGreaterThan(-1);
    expect(instructions.filter((line) => line.includes(NAME))).toEqual([`ARG ${NAME}=""`]);
  });

  it("puts it immediately before the `next build` step, so every earlier layer's cache key is the same whether the argument is set or not", () => {
    // Docker counts an ARG as an input of every RUN after it. Anything before this line is unaffected by it.
    // MUTATION: moving the declaration up, above `prisma generate` or the dependency stage, fails here.
    expect(instructions[declaration + 1]).toMatch(/^RUN --mount=type=cache,id=tacbookings-next-build,[^ ]* pnpm run build$/);
    expect(instructions.slice(0, declaration).filter((line) => line.includes(NAME))).toEqual([]);
  });

  it("is in the builder stage and reaches nothing after the build: no ENV, and nothing in the runner stage", () => {
    const stage = instructions.slice(0, declaration).filter((line) => line.startsWith("FROM ")).at(-1);
    expect(stage).toMatch(/ AS builder$/);
    const after = instructions.slice(declaration + 2);
    expect(after[0]).toMatch(/^FROM .* AS runner$/);
    expect(instructions.some((line) => /^ENV\b.*SKIP_BUILD_TYPECHECK/.test(line))).toBe(false);
  });

  it("is not in the source before the declaration, comments included", () => {
    // The earlier layers' text, comments and all, never names it: only the declaration does.
    const declarationOffset = source.indexOf(`ARG ${NAME}=""`);
    expect(declarationOffset).toBeGreaterThan(-1);
    expect(occurrences(source.slice(0, declarationOffset))).toBe(0);
  });
});

describe("nothing else sets the argument (#5675)", () => {
  // Everything that builds an image or deploys one, and every file an operator reads to configure a build.
  const files: string[] = [];
  const walk = (relative: string) => {
    const absolute = path.join(root, relative);
    if (!statSync(absolute).isDirectory()) {
      files.push(relative);
      return;
    }
    for (const entry of readdirSync(absolute)) walk(path.posix.join(relative, entry));
  };
  for (const entry of [".github", "scripts", "deploy", "e2e", "load", "config"]) walk(entry);
  // Root files that build an image, define a stack or list settings: Compose's default names (`compose.yaml`,
  // `compose.*.yml`) as well as `docker-compose*`, any `*.example` (`.env.example`, `.env.staging.example`), a
  // `docker-bake.hcl`, another Dockerfile, the manifests and the operator's docs.
  const rootBuildFile = /^(?:docker-compose.*\.ya?ml|compose(?:\..+)?\.ya?ml|docker-bake.*|.*\.hcl|Dockerfile.*|Caddyfile.*|Makefile|justfile|package\.json|playwright\.config\.ts|CONFIGURATION\.md|DEPLOYMENT\.md|.*\.example)$/i;
  for (const entry of readdirSync(root)) {
    if (statSync(path.join(root, entry)).isFile() && rootBuildFile.test(entry) && entry !== "Dockerfile") files.push(entry);
  }

  // The files that may name it: the one workflow, and the tests that pin it.
  const allowed = new Set([
    ".github/workflows/e2e.yml",
    "scripts/ci/e2e-image-skips-typecheck.test.ts",
  ]);

  it("is named by no other workflow, action, script, compose file or setting list", () => {
    // MUTATION: setting it in ci.yml (the Production build job, the image gate or the publish build) fails here.
    const named = files.filter((file) => !allowed.has(file) && occurrences(read(file)) > 0);
    expect(named).toEqual([]);
  });

  it("is not a documented deployment setting: .env.example, the compose files and CONFIGURATION.md never list it", () => {
    const settingFiles = files.filter((entry) => !entry.includes("/") && /^(?:docker-compose|compose|\.env)|\.example$|^(?:CONFIGURATION|DEPLOYMENT)\.md$/i.test(entry));
    // The census is not vacuous: it reaches both example files, the two docs and `docker-compose.yml`.
    expect(settingFiles).toEqual(expect.arrayContaining([".env.example", ".env.staging.example", "CONFIGURATION.md", "DEPLOYMENT.md", "docker-compose.yml"]));
    for (const file of settingFiles) expect(occurrences(read(file)), file).toBe(0);
  });

  it("is passed to no docker build other than e2e.yml's: every other image build is listed and lacks it", () => {
    // The builds that ship or gate what ships. Each must exist (so a rename cannot empty this list) and stay type checked.
    const imageBuilders = [".github/workflows/ci.yml", ".github/workflows/e2e-rollover-proof.yml", "scripts/run-production-blue-green-deploy.sh"];
    for (const file of imageBuilders) {
      const text = withoutComments(read(file));
      expect(text, file).toMatch(/Dockerfile|docker build|docker compose|docker buildx/);
      expect(occurrences(text), file).toBe(0);
    }
  });
});

describe("the required Typecheck and Production build jobs still check the types, and do not skip them (#5675)", () => {
  // The existing pins (`review-findings-contracts.test.ts` for Typecheck, `require-test-shards.test.mjs` for `verify`'s
  // gate) stay; this ties the two jobs to the commands that type check, now that the test image's build does not.
  const ci = parseWorkflowYaml(read(".github/workflows/ci.yml"));
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

  it("Typecheck runs `next typegen` then tsc on the app, test and e2e projects", () => {
    expect(ci.jobs.typecheck?.name).toBe("Typecheck");
    expect(stepsOf(".github/workflows/ci.yml", "typecheck").find((step) => step.name === "Typecheck")?.run).toBe("pnpm run typecheck");
    expect(pkg.scripts.typecheck).toBe("pnpm run typecheck:src && tsc --noEmit -p tsconfig.test.json && tsc --noEmit -p tsconfig.e2e.json");
    expect(pkg.scripts["typecheck:src"]).toBe("next typegen && tsc --noEmit -p tsconfig.json");
  });

  it("Production build runs `next build` itself, with Next's default (type check on)", () => {
    expect(ci.jobs.build?.name).toBe("Production build");
    expect(pkg.scripts.build).toBe("prisma generate && next build");
    const build = stepsOf(".github/workflows/ci.yml", "build").find((step) => step.name === "Build");
    expect(build?.env).toEqual({ NODE_OPTIONS: "--max-old-space-size=8192" });
    expect(build?.if).toBeUndefined();
  });

  describe("and shows from the build's own log that the check was not skipped and finished", () => {
    const build = stepsOf(".github/workflows/ci.yml", "build").find((step) => step.name === "Build");
    const lines = (build?.run ?? "").split("\n").map((line) => line.trim()).filter(Boolean);

    it("runs the build through tee under pipefail, then the guard on that log, in the one required step", () => {
      // `shell: bash` is `bash -eo pipefail`, so a failed build still fails the step; plain `run` has no pipefail.
      // MUTATION: dropping `shell: bash`, the `tee`, or the guard line fails here.
      expect(build?.shell).toBe("bash");
      expect(lines).toEqual([
        'pnpm run build 2>&1 | tee "$RUNNER_TEMP/next-build.log"',
        'bash scripts/ci/check-build-type-checked.sh "$RUNNER_TEMP/next-build.log"',
      ]);
      expect(build?.["continue-on-error"]).toBeUndefined();
    });

    it("uses the strings Next itself prints, read from the installed Next.js", () => {
      const nextRoot = path.dirname(createRequire(import.meta.url).resolve("next/package.json"));
      const typeCheck = readFileSync(path.join(nextRoot, "dist", "build", "type-check.js"), "utf8");
      const guard = read("scripts/ci/check-build-type-checked.sh");
      // Skipped: "Skipping validation of types". Ran: "Finished TypeScript in". With the skip on, Next prints
      // "Finished TypeScript config validation in" instead, which is not the second string.
      expect(typeCheck).toContain("_log.info('Skipping validation of types');");
      expect(typeCheck).toContain("`Finished TypeScript${ignoreTypeScriptErrors ? ' config validation' : ''} in ");
      // Where the line is printed: with no TTY (CI), Next's spinner logs `<prefix> <text> ...` with console.log.
      // MUTATION: an upgrade that stops printing spinner text without a TTY fails here, not in the required job.
      const spinner = readFileSync(path.join(nextRoot, "dist", "build", "spinner.js"), "utf8");
      expect(spinner).toContain("function createSpinner(text, options = {}, logFn = console.log) {");
      expect(spinner).toContain("let prefixText = `${_log.prefixes.info} ${text} `;");
      expect(spinner).toContain("if (process.stdout.isTTY) {");
      expect(spinner).toContain("logFn(prefixText ? prefixText + '...' : text);");
      expect(guard).toContain('"Skipping validation of types"');
      expect(guard).toContain('"Finished TypeScript in"');
    });

    // The shell itself, on small sample outputs (no build runs).
    const check = (log: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), "build-typecheck-"));
      try {
        const file = path.join(dir, "next-build.log");
        writeFileSync(file, log);
        return spawnSync("bash", [path.join(root, "scripts/ci/check-build-type-checked.sh"), file], { encoding: "utf8" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("passes a log in which the type check finished, with or without terminal colour codes", () => {
      expect(check("Compiled successfully in 94s\nFinished TypeScript in 79s\n").status).toBe(0);
      expect(check("Compiled successfully in 94s\n\u001b[1mFinished TypeScript\u001b[22m in 79s\n").status).toBe(0);
    });

    it("fails a log that says the check was skipped, even if it also says it finished", () => {
      // MUTATION: deleting the "Skipping validation of types" test from the script fails the second case here.
      for (const log of ["Skipping validation of types\nFinished TypeScript config validation in 1s\n", "Skipping validation of types\nFinished TypeScript in 5s\n"]) {
        const result = check(log);
        expect(result.status, log).toBe(1);
        expect(result.stderr, log).toContain("Skipping validation of types");
      }
    });

    it("fails a log that never says the check finished, or that is not given", () => {
      expect(check("Compiled successfully in 94s\n").status).toBe(1);
      expect(check("").status).toBe(1);
      const noArgument = spawnSync("bash", [path.join(root, "scripts/ci/check-build-type-checked.sh")], { encoding: "utf8" });
      expect(noArgument.status).toBe(2);
    });
  });

  it("neither job, nor anything in ci.yml, sets the argument", () => {
    // MUTATION: `SKIP_BUILD_TYPECHECK: "1"` in the Production build job's env or its Build step fails here.
    for (const job of ["typecheck", "build"]) {
      expect(JSON.stringify(ci.jobs[job]), job).not.toContain(NAME);
    }
    expect(occurrences(read(".github/workflows/ci.yml"))).toBe(0);
  });

  it("`verify` still requires both jobs by name, so a type error still blocks the merge", () => {
    const gate = stepsOf(".github/workflows/ci.yml", "verify").find((step) => step.run?.startsWith("node scripts/ci/require-test-shards.mjs"));
    expect(gate?.run).toMatch(/--job Typecheck /);
    expect(gate?.run).toContain('--job "Production build"');
  });
});

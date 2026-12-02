import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { PlaywrightTestConfig } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";
import { PLAYWRIGHT_TEST_FILE, parseE2eShard } from "./e2e-spec-shard.mjs";

/*
  #5671: every browser spec runs exactly once per E2E run. The deal in
  e2e-spec-shard.mjs is proven separately for any shard count; this joins the
  three things that decide what actually runs: the jobs e2e.yml starts (with
  their matrix expanded, their E2E_SHARD / E2E_MULTI_LODGE env and their
  `playwright-args`), and the real playwright.config.ts each job loads. A
  shard added to the gate but not the matrix, `pre-setup` let into a second
  shard, or the multi-lodge job losing its `--project` filter fails here.

  The census reads only what it understands: a matrix key other than `shard`,
  an unexpanded `${{ }}`, a `playwright-args` other than `--project=<name>`,
  a string (glob) pattern, a project with its own `testDir`, or a top-level
  `testMatch`/`testIgnore` in the config fails instead of being guessed at.
*/

const ROOT = path.resolve(__dirname, "..", "..");
const E2E_DIR = path.join(ROOT, "e2e");
const E2E_ROOT = path.resolve(E2E_DIR).split(path.sep).join("/");
const RUN_ACTION = "./.github/actions/e2e-run";
const MATRIX_SHARD = "${{ matrix.shard }}";
// A second device pass over a few desktop specs (#4466), counted on its own.
const MOBILE_PROJECT = "mobile";

type Project = NonNullable<PlaywrightTestConfig["projects"]>[number];
type BrowserRun = { label: string; shard: string; multiLodge: string; projects: string[] };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Every spec file under e2e/, as absolute `/`-separated paths, the form Playwright matches. */
function specFiles(): string[] {
  return readdirSync(E2E_DIR, { recursive: true })
    .map((entry) => String(entry).split(path.sep).join("/"))
    .filter((file) => PLAYWRIGHT_TEST_FILE.test(file))
    .map((file) => `${E2E_ROOT}/${file}`)
    .sort();
}

/** Each browser job instance e2e.yml starts, with its matrix expanded. */
function browserRuns(): BrowserRun[] {
  const workflow = parseWorkflowYaml(readFileSync(path.join(ROOT, ".github", "workflows", "e2e.yml"), "utf8"));
  const runs: BrowserRun[] = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const actionSteps = (job.steps ?? []).filter((item) => item.uses === RUN_ACTION);
    // A browser run this census cannot see would run specs it never counts.
    const direct = (job.steps ?? []).find((item) => /e2e-stack\.sh\s+run\b|\bplaywright\s+test\b/.test(String(item.run ?? "")));
    if (direct) throw new Error(`${id}: runs Playwright without ${RUN_ACTION}, which the census does not read`);
    if (actionSteps.length === 0) continue;
    if (actionSteps.length > 1) throw new Error(`${id}: the census reads one ${RUN_ACTION} step per job, not ${actionSteps.length}`);
    // The config drops any spec this names; a job that set it would run fewer specs than the census counts.
    if (job.env?.E2E_EXCLUDE_SPECS !== undefined) throw new Error(`${id}: the census does not read a job's E2E_EXCLUDE_SPECS`);
    const step = actionSteps[0];
    const matrix = (job.strategy as { matrix?: Record<string, unknown> } | undefined)?.matrix ?? {};
    const extraKeys = Object.keys(matrix).filter((key) => key !== "shard");
    if (extraKeys.length > 0) throw new Error(`${id}: the census reads only a \`shard\` matrix, not ${extraKeys.join(", ")}`);
    const values = Array.isArray(matrix.shard) ? matrix.shard.map(String) : [undefined];
    const args = String((step.with as Record<string, unknown> | undefined)?.["playwright-args"] ?? "").trim();
    const projects = args === "" ? [] : args.split(/\s+/).map((arg) => {
      const match = /^--project=([\w-]+)$/.exec(arg);
      if (!match) throw new Error(`${id}: the census cannot read playwright-args ${arg}`);
      return match[1];
    });
    for (const value of values) {
      const expand = (text: string | undefined) => {
        const out = value === undefined ? (text ?? "") : (text ?? "").replaceAll(MATRIX_SHARD, value);
        if (out.includes("${{")) throw new Error(`${id}: unexpanded expression in ${out}`);
        return out;
      };
      runs.push({
        label: value === undefined ? id : `${id} (${value})`,
        shard: expand(job.env?.E2E_SHARD),
        multiLodge: expand(job.env?.E2E_MULTI_LODGE),
        projects,
      });
    }
  }
  return runs;
}

/** The config one job loads, with only that job's env. */
async function loadConfig(run: BrowserRun): Promise<PlaywrightTestConfig> {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("E2E_SHARD", run.shard);
  vi.stubEnv("E2E_MULTI_LODGE", run.multiLodge);
  vi.stubEnv("E2E_EXCLUDE_SPECS", "");
  const { default: config } = await import("../../playwright.config");
  // Top-level patterns would apply to every project; this census does not model them.
  if (config.testMatch !== undefined || config.testIgnore !== undefined) throw new Error(`${run.label}: the census does not read a top-level testMatch/testIgnore`);
  if (path.resolve(config.testDir ?? "") !== path.resolve(E2E_DIR)) throw new Error(`${run.label}: the config's testDir is not e2e/`);
  // Each of these changes which tests run without changing which files match.
  for (const key of ["grep", "grepInvert", "shard"] as const) {
    if (config[key] !== undefined && config[key] !== null) throw new Error(`${run.label}: the census does not read a top-level ${key}`);
  }
  return config;
}

/** The projects Playwright runs for `--project` names: those named and, transitively, their dependencies. */
function selectedProjects(config: PlaywrightTestConfig, names: string[], label: string): Project[] {
  const all = config.projects ?? [];
  if (names.length === 0) return all;
  const byName = new Map(all.map((project) => [project.name, project]));
  const chosen = new Map<string, Project>();
  const visit = (name: string) => {
    const project = byName.get(name);
    if (!project) throw new Error(`${label}: --project=${name} names no project in the config`);
    if (chosen.has(name)) return;
    chosen.set(name, project);
    for (const dependency of project.dependencies ?? []) visit(dependency);
  };
  names.forEach(visit);
  return [...chosen.values()];
}

function regexps(value: Project["testMatch"] | Project["testIgnore"], fallback: RegExp[], what: string): RegExp[] {
  if (value === undefined) return fallback;
  const list: unknown[] = Array.isArray(value) ? value : [value];
  return list.map((item) => {
    if (!(item instanceof RegExp)) throw new Error(`${what}: the census reads RegExp patterns only, not ${JSON.stringify(item)}`);
    return item;
  });
}

/** The spec files one project picks up: Playwright tests both patterns against the absolute path. */
function projectFiles(project: Project, files: string[], label: string): string[] {
  const what = `${label} [${project.name}]`;
  if (project.testDir !== undefined) throw new Error(`${what}: the census does not read a project's own testDir`);
  // A filter or a repeat inside a project changes what runs while its files still match; a
  // teardown project would run outside the dependency chain this census follows.
  for (const key of ["grep", "grepInvert", "repeatEach", "teardown"] as const) {
    if (project[key] !== undefined) throw new Error(`${what}: the census does not read a project's ${key}`);
  }
  const match = regexps(project.testMatch, [PLAYWRIGHT_TEST_FILE], what);
  const ignore = regexps(project.testIgnore, [], what);
  return files.filter((file) => match.some((re) => re.test(file)) && !ignore.some((re) => re.test(file)));
}

describe("every E2E spec runs exactly once per run (#5671)", () => {
  it("runs each spec file under e2e/ in exactly one desktop project of exactly one job", async () => {
    const files = specFiles();
    const runs = browserRuns();

    // Vacuity guards: the census saw the three kinds of spec and every job kind.
    expect(files.some((file) => file.includes("/multi-lodge/"))).toBe(true);
    expect(files.some((file) => file.includes("/pre-setup/"))).toBe(true);
    expect(files.length).toBeGreaterThan(20);

    // The single-lodge jobs are shards 1 to N of one N, each exactly once.
    const shards = runs.filter((run) => run.shard !== "").map((run) => parseE2eShard(run.shard));
    const total = shards[0]?.total ?? 0;
    expect(total, "shard count").toBeGreaterThanOrEqual(2);
    expect(shards.every((shard) => shard?.total === total), runs.map((run) => run.shard).join(", ")).toBe(true);
    expect(shards.map((shard) => shard?.index).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(runs.filter((run) => run.multiLodge === "1").map((run) => run.label)).toEqual(["multi-lodge"]);

    const desktop = new Map<string, string[]>(files.map((file) => [file, []]));
    const mobile = new Map<string, string[]>();
    for (const run of runs) {
      const config = await loadConfig(run);
      for (const project of selectedProjects(config, run.projects, run.label)) {
        const where = `${run.label} [${project.name}]`;
        for (const file of projectFiles(project, files, run.label)) {
          const seen = project.name === MOBILE_PROJECT ? mobile : desktop;
          seen.set(file, [...(seen.get(file) ?? []), where]);
        }
      }
    }

    const notOnce = [...desktop].filter(([, where]) => where.length !== 1).map(([file, where]) => `${path.relative(ROOT, file)}: ${where.join(", ") || "never"}`);
    expect(notOnce).toEqual([]);
    // The phone pass is a second run of a few desktop specs, made once per run.
    expect(mobile.size).toBeGreaterThan(0);
    const mobileNotOnce = [...mobile].filter(([, where]) => where.length !== 1).map(([file, where]) => `${path.relative(ROOT, file)}: ${where.join(", ")}`);
    expect(mobileNotOnce).toEqual([]);
  });
});

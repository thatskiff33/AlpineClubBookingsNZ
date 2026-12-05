#!/usr/bin/env node
// #5351: how long each real-PostgreSQL test file takes run COLD AND ALONE.
//
// CI runs a shard's realdb files in one `vitest run`, so modules are loaded and
// transformed before most suites start. A file run on its own, on a fresh
// database, with no transform cache, pays all of that inside its first hook or
// test. That is how #5331's Xero suite passed CI and timed out at 5 s for a
// reviewer. This script measures that case for every file, so the realdb
// timeout policy (`src/lib/__tests__/support/realdb-timeouts.ts`) is sized
// from figures rather than a guess. The figures it wrote last are in
// `docs/REALDB_COLD_TIMINGS.md`.
//
// For each file, one at a time: recreate the race database from a template
// migrated once, delete Vite's and Vitest's caches (the transform cache is what
// makes a run cold), and run `vitest run <file>` with the `realdb-all` job's
// env and limits far above any measurement, so a slow file is measured rather
// than cut off. This module is also the run's reporter (the default export).
//
// Start a THROWAWAY PostgreSQL and migrate the template first. Before running
// psql, the CLI checks the fixed loopback host, port and race database name;
// those checks cannot tell whether the caller dedicated the cluster to tests.
//
//   createdb -h 127.0.0.1 -p 55442 -U postgres concurrency_race_tpl
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55442/concurrency_race_tpl \
//     pnpm exec prisma migrate deploy
//   node scripts/ci/realdb-cold-timings.mjs --port 55442 --out /tmp/cold.jsonl \
//     [--markdown docs/REALDB_COLD_TIMINGS.table.md] [file ...]
//
// With no files it measures every `*.realdb.test.ts` (`findRealdbFiles`),
// quarantined ones included and marked. Results are appended to `--out` one
// JSON line per file, and a file already there is not run again, so a killed
// run resumes where it stopped.
//
// While a file runs, the reporter appends one JSON line per finished test and
// hook to `<out>.live.jsonl`, so a run that is killed still leaves what it
// measured. If only the Vitest child died, its file's `--out` row carries those
// tests and hooks and an error saying it stopped. If this script died too, the
// next run moves the leftover lines to `<out>.stopped.jsonl` before it resumes.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { assertSafeRaceDbUrl } from "../../src/lib/__tests__/support/race-db-url.ts";
import { isMainModule } from "../lib/is-main-module.mjs";
import { findRealdbFiles, readQuarantine } from "./realdb-files.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Vitest's defaults, which a realdb file relied on before the policy. */
export const DEFAULT_TEST_TIMEOUT_MS = 5_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
/** "Close to the limit": 80% of each default. */
export const NEAR_FRACTION = 0.8;
/**
 * Far above any measurement, so a slow file is measured, not cut off. Also how
 * the reporter tells a test on the run's limit from one with its own, so no
 * suite may use this value: suites use up to 900 s, and the run stops at 30 min.
 */
const MEASURE_TIMEOUT_MS = 3_600_000;
// The vitest run's limit: concurrency-lock-races takes about 9 minutes in CI.
const RUN_TIMEOUT_MS = 30 * 60_000;
const CACHE_DIRS = ["node_modules/.vitest-cache", "node_modules/.vite", "node_modules/.vite-temp"];
const ERROR_EXCERPT_CHARS = 300;
const RACE_DB = "concurrency_race_1881";
const TEMPLATE_DB = "concurrency_race_tpl";

/**
 * One measured file as the reporter records it.
 * @typedef {{ name: string, ms: number, timeoutMs: number | null, state: string }} TestTiming
 * @typedef {{ name: string, ms: number }} HookTiming
 * @typedef {{ file: string, quarantined?: boolean, wallMs: number, tests: TestTiming[],
 *   hooks: HookTiming[], errors: string[] }} FileTiming
 */

const byMs = (a, b) => b.ms - a.ms;

/**
 * One file's verdict. A test's `timeoutMs` is null when it relied on the
 * default; a test with its own limit is judged against that limit instead, so
 * the default's threshold only applies to tests that used the default. Hook
 * limits are not visible to a reporter, so every hook is judged against the
 * default hook limit: a hook with its own larger limit shows as near or over,
 * and the docs table says which ones have one.
 * @param {FileTiming} timing
 */
export function summariseFile(timing) {
  const ran = timing.tests.filter((test) => test.state === "passed" || test.state === "failed");
  const failed = timing.tests.some((test) => test.state === "failed") || timing.errors.length > 0;
  const status = failed ? "fail" : ran.length === 0 ? "skip" : "pass";
  const onDefault = ran.filter((test) => test.timeoutMs === null).sort(byMs);
  const overOwn = ran.filter((test) => test.timeoutMs !== null && test.ms > test.timeoutMs);
  const slowestTest = [...ran].sort(byMs)[0] ?? null;
  const slowestDefaultTest = onDefault[0] ?? null;
  const slowestHook = [...timing.hooks].sort(byMs)[0] ?? null;
  const flags = [];
  if (slowestDefaultTest && slowestDefaultTest.ms >= DEFAULT_TEST_TIMEOUT_MS * NEAR_FRACTION) {
    flags.push(slowestDefaultTest.ms >= DEFAULT_TEST_TIMEOUT_MS ? "test over 5 s" : "test near 5 s");
  }
  if (slowestHook && slowestHook.ms >= DEFAULT_HOOK_TIMEOUT_MS * NEAR_FRACTION) {
    flags.push(slowestHook.ms >= DEFAULT_HOOK_TIMEOUT_MS ? "hook over 10 s" : "hook near 10 s");
  }
  if (overOwn.length > 0) flags.push("test over its own timeout");
  return {
    file: timing.file,
    quarantined: Boolean(timing.quarantined),
    status,
    wallMs: timing.wallMs,
    slowestTest,
    slowestDefaultTest,
    slowestHook,
    flags,
    error: timing.errors[0]?.slice(0, ERROR_EXCERPT_CHARS) ?? null,
  };
}

/**
 * Every file's verdict, slowest first, and the cold maxima the policy is sized
 * from: the slowest test that relied on the default limit, and the slowest hook.
 * @param {FileTiming[]} timings
 */
export function summariseTimings(timings) {
  const files = timings.map(summariseFile).sort((a, b) => b.wallMs - a.wallMs);
  const maxOf = (pick) =>
    files.reduce((best, row) => {
      const candidate = pick(row);
      return candidate && (!best || candidate.ms > best.ms) ? { ...candidate, file: row.file } : best;
    }, null);
  return {
    files,
    flagged: files.filter((row) => row.flags.length > 0 || row.status === "fail"),
    maxDefaultTest: maxOf((row) => row.slowestDefaultTest),
    maxHook: maxOf((row) => row.slowestHook),
  };
}

const seconds = (ms) => (ms === null || ms === undefined ? "–" : (ms / 1000).toFixed(1));
// Backslashes first, then pipes: escaping only the pipe lets a name ending in
// `\` turn the added `\|` back into a bare column separator.
const cell = (text) =>
  String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
const HOOK_NAME_CHARS = 90;
const clip = (text) => (text.length > HOOK_NAME_CHARS ? `${text.slice(0, HOOK_NAME_CHARS - 1)}…` : text);

/** The summary as the markdown table `docs/REALDB_COLD_TIMINGS.md` carries. */
export function renderTimingsTable(summary) {
  const lines = [
    "| File | Result | Wall s | Slowest test s | Slowest hook s | Flags |",
    "| --- | --- | ---: | ---: | ---: | --- |",
  ];
  for (const row of summary.files) {
    const result = row.quarantined ? `${row.status} (quarantined)` : row.status;
    const test = row.slowestTest
      ? `${seconds(row.slowestTest.ms)}${row.slowestTest.timeoutMs === null ? "" : ` (own ${seconds(row.slowestTest.timeoutMs)})`}`
      : "–";
    const hook = row.slowestHook ? `${seconds(row.slowestHook.ms)} ${clip(row.slowestHook.name)}` : "–";
    const flags = [...row.flags, row.error ? `error: ${row.error}` : ""].filter(Boolean).join("; ");
    lines.push(`| \`${row.file}\` | ${result} | ${seconds(row.wallMs)} | ${test} | ${cell(hook)} | ${cell(flags)} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** The live record of the file being measured, and where a killed script's leftover is kept. */
const liveRecordPath = (out) => `${resolve(out)}.live.jsonl`;
const stoppedRecordPath = (out) => `${resolve(out)}.stopped.jsonl`;

/** Appends one line to the live record as soon as it is known, so a killed run keeps it. */
function record(line) {
  const live = process.env.REALDB_COLD_TIMINGS_REPORT;
  if (live) appendFileSync(live, `${JSON.stringify(line)}\n`);
}

/**
 * What a live record holds. `ended` is false when the run was cut off before
 * Vitest finished; a last line torn by the kill is dropped.
 */
export function readLiveRecord(path) {
  const lines = !existsSync(path)
    ? []
    : readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  const of = (kind) => lines.filter((line) => line.kind === kind);
  return {
    tests: of("test").map(({ name, ms, timeoutMs, state }) => ({ name, ms, timeoutMs, state })),
    hooks: of("hook").map(({ name, ms }) => ({ name, ms })),
    errors: of("error").map((line) => line.message),
    ended: lines.some((line) => line.kind === "end"),
  };
}

/**
 * The run's reporter: per test its time, state and own limit (null when it
 * used the run's limit), and per suite or test hook group its time. Each is
 * appended to the live record as it finishes, never held until the run ends.
 * Hook times come from the worker's throttled task updates, so each is good to
 * about 100 ms, and a group of same-kind hooks on one suite is timed together.
 * A test's time includes its `beforeEach`/`afterEach` hooks. Both are upper
 * bounds on what one Vitest limit sees.
 */
export default class RealdbColdTimingsReporter {
  constructor() {
    this.open = new Map();
  }

  onHookStart({ name, entity }) {
    this.open.set(`${entity.id}:${name}`, performance.now());
  }

  onHookEnd({ name, entity }) {
    const key = `${entity.id}:${name}`;
    const started = this.open.get(key);
    if (started === undefined) return;
    this.open.delete(key);
    const ms = Math.round(performance.now() - started);
    // An empty hook group (most `beforeEach`es here) says nothing.
    if (ms === 0) return;
    const owner = entity.type === "module" ? "file" : entity.fullName;
    record({ kind: "hook", name: `${name} (${owner})`, ms });
  }

  onTestCaseResult(testCase) {
    const result = testCase.result();
    const timeout = testCase.task.timeout;
    record({
      kind: "test",
      name: testCase.fullName,
      ms: Math.round(testCase.diagnostic()?.duration ?? 0),
      timeoutMs: timeout === MEASURE_TIMEOUT_MS || timeout === undefined ? null : timeout,
      state: result.state,
    });
    for (const error of result.errors ?? []) record({ kind: "error", message: `${testCase.fullName}: ${error.message}` });
  }

  onTestModuleEnd(testModule) {
    for (const error of testModule.errors()) record({ kind: "error", message: error.message });
  }

  onTestRunEnd(_modules, unhandledErrors) {
    for (const error of unhandledErrors) record({ kind: "error", message: `unhandled: ${error.message}` });
    record({ kind: "end" });
  }
}

export function parseArgs(argv) {
  const options = { port: null, out: null, markdown: null, files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" || arg === "--out" || arg === "--markdown") {
      const value = argv[(i += 1)];
      if (!value) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  if (!options.port || !options.out) throw new Error("--port and --out are required");
  if (!/^\d+$/.test(options.port)) throw new Error("--port must be a decimal port number");
  options.raceUrl = `postgresql://postgres:postgres@127.0.0.1:${options.port}/${RACE_DB}`;
  assertSafeRaceDbUrl(options.raceUrl, "cold timings");
  return options;
}

function readDone(out) {
  if (!existsSync(out)) return [];
  return readFileSync(out, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** psql's environment: PATH and the disposable cluster's password, nothing else from the caller. */
export function psqlEnv(callerEnv = process.env) {
  return { PATH: callerEnv.PATH, PGPASSWORD: "postgres" };
}

/**
 * The measured Vitest child's environment: PATH, a larger V8 heap when the
 * caller's NODE_OPTIONS is exactly `--max-old-space-size=N`, and the
 * `realdb-all` job's env (.github/workflows/ci.yml) pointed at the race
 * database. GitHub's `CI=true` is set because minimum-stay-policy-trigger needs
 * it to run. Nothing else from the caller reaches the child.
 */
export function vitestEnv(raceUrl, report, callerEnv = process.env) {
  const nodeOptions = callerEnv.NODE_OPTIONS ?? "";
  return {
    PATH: callerEnv.PATH,
    ...(/^--max-old-space-size=\d+$/.test(nodeOptions) && { NODE_OPTIONS: nodeOptions }),
    CI: "true",
    RUN_CONCURRENCY_RACE_TESTS: "1",
    DATABASE_URL: raceUrl,
    CONCURRENCY_RACE_DATABASE_URL: raceUrl,
    DATA_MIGRATION_VERIFICATION_DATABASE_URL: raceUrl,
    REALDB_COLD_TIMINGS_REPORT: report,
  };
}

function psql(port, sql, runner) {
  const run = runner("psql", ["-X", "-h", "127.0.0.1", "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qc", sql], {
    env: psqlEnv(),
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`psql failed: ${run.stderr}`);
}

/** Deleting Vite's and Vitest's caches is what makes the next run cold. */
function clearTransformCaches() {
  for (const dir of CACHE_DIRS) rmSync(resolve(REPO_ROOT, dir), { recursive: true, force: true });
}

function measureFile(file, { port, raceUrl, out }, quarantined, { runner, clearCaches }) {
  psql(port, `DROP DATABASE IF EXISTS ${RACE_DB} WITH (FORCE)`, runner);
  psql(port, `CREATE DATABASE ${RACE_DB} TEMPLATE ${TEMPLATE_DB}`, runner);
  clearCaches();
  const live = liveRecordPath(out);
  writeFileSync(live, `${JSON.stringify({ kind: "file", file })}\n`);
  const started = performance.now();
  const run = runner(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", file, `--testTimeout=${MEASURE_TIMEOUT_MS}`, `--hookTimeout=${MEASURE_TIMEOUT_MS}`,
      `--reporter=${fileURLToPath(import.meta.url)}`],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: RUN_TIMEOUT_MS,
      env: vitestEnv(raceUrl, live),
    },
  );
  const wallMs = Math.round(performance.now() - started);
  const { ended, ...recorded } = readLiveRecord(live);
  rmSync(live, { force: true });
  if (!ended) {
    // First, so the row's error excerpt says the figures are partial.
    recorded.errors.unshift(
      `stopped before the run ended (exit ${run.status ?? run.signal}), ${recorded.tests.length} tests and ${recorded.hooks.length} hooks recorded: ${(run.stderr || run.stdout || "").slice(-ERROR_EXCERPT_CHARS)}`,
    );
  }
  return { file, quarantined, wallMs, ...recorded };
}

/**
 * @param {string[]} argv
 * @param {{ runner?: typeof spawnSync, clearCaches?: () => void }} [seams] Tests
 *   replace both: the real ones run psql and Vitest and delete the checkout's caches.
 */
export function main(argv, { runner = spawnSync, clearCaches = clearTransformCaches } = {}) {
  const options = parseArgs(argv);
  // A live record still here means this script was killed while measuring a file.
  const leftover = liveRecordPath(options.out);
  if (existsSync(leftover)) {
    appendFileSync(stoppedRecordPath(options.out), readFileSync(leftover));
    rmSync(leftover);
    console.log(`Kept a killed run's partial figures in ${stoppedRecordPath(options.out)}`);
  }
  const quarantine = new Set(readQuarantine());
  const files = options.files.length > 0 ? options.files : findRealdbFiles();
  const done = new Set(readDone(options.out).map((row) => row.file));
  for (const file of files) {
    if (done.has(file)) continue;
    const timing = measureFile(file, options, quarantine.has(file), { runner, clearCaches });
    appendFileSync(options.out, `${JSON.stringify(timing)}\n`);
    const row = summariseFile(timing);
    console.log(`${row.status}\t${seconds(row.wallMs)}s\t${row.flags.join(", ")}\t${file}`);
  }
  const summary = summariseTimings(readDone(options.out));
  if (options.markdown) writeFileSync(options.markdown, renderTimingsTable(summary));
  console.log(`Slowest test on the default limit: ${JSON.stringify(summary.maxDefaultTest)}`);
  console.log(`Slowest hook: ${JSON.stringify(summary.maxHook)}`);
  console.log(`<!-- realdb-cold-max test-ms=${summary.maxDefaultTest?.ms ?? 0} hook-ms=${summary.maxHook?.ms ?? 0} -->`);
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`realdb-cold-timings.mjs: ${error.message}`);
    process.exitCode = 2;
  }
}

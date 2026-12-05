import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import RealdbColdTimingsReporter, {
  main,
  parseArgs,
  psqlEnv,
  readLiveRecord,
  renderTimingsTable,
  summariseFile,
  summariseTimings,
  vitestEnv,
} from "./realdb-cold-timings.mjs";

describe("cold timings CLI safety", () => {
  it.each(["5432", "55441", "0", "65536", "55442/foo", "55442@remote"])('refuses port %s before running psql', (port) => {
    const runner = vi.fn();
    expect(() => main(["--port", port, "--out", "unused"], { runner, clearCaches: vi.fn() })).toThrow();
    expect(runner).not.toHaveBeenCalled();
  });

  it("only accepts the fixed loopback host", () => {
    const args = ["--port", "55442", "--out", "timings.jsonl"];
    expect(new URL(parseArgs(args).raceUrl).hostname).toBe("127.0.0.1");
    expect(() => parseArgs([...args, "--host", "elsewhere"])).toThrow("Unknown option --host");
  });
});

describe("cold timings child environments", () => {
  const caller = {
    PATH: "/usr/bin",
    DATABASE_URL: "postgresql://prod.example/club",
    PGHOST: "prod.example",
    NODE_OPTIONS: "--require ./x.js",
  };
  const raceUrl = "postgresql://postgres:postgres@127.0.0.1:55442/concurrency_race_1881";

  it("gives psql only PATH and the disposable password", () => {
    expect(psqlEnv(caller)).toEqual({ PATH: "/usr/bin", PGPASSWORD: "postgres" });
  });

  // The whole object, not key by key: a new variable that leaks through fails here.
  const scrubbed = {
    PATH: "/usr/bin",
    CI: "true",
    RUN_CONCURRENCY_RACE_TESTS: "1",
    DATABASE_URL: raceUrl,
    CONCURRENCY_RACE_DATABASE_URL: raceUrl,
    DATA_MIGRATION_VERIFICATION_DATABASE_URL: raceUrl,
    REALDB_COLD_TIMINGS_REPORT: "report.jsonl",
  };

  it("keeps the caller's database settings and NODE_OPTIONS from the Vitest child", () => {
    expect(vitestEnv(raceUrl, "report.jsonl", caller)).toEqual(scrubbed);
  });

  it("passes an exact --max-old-space-size through", () => {
    expect(vitestEnv(raceUrl, "report.jsonl", { ...caller, NODE_OPTIONS: "--max-old-space-size=6144" })).toEqual({
      ...scrubbed,
      NODE_OPTIONS: "--max-old-space-size=6144",
    });
  });

  it.each(["--require ./x.js", "--max-old-space-size=6144 --inspect", " --max-old-space-size=6144"])(
    "drops NODE_OPTIONS %j",
    (nodeOptions) => {
      expect(vitestEnv(raceUrl, "report.jsonl", { ...caller, NODE_OPTIONS: nodeOptions })).toEqual(scrubbed);
    },
  );
});

/** A finished test as Vitest hands it to a reporter. */
const testCase = (fullName, duration, timeout) => ({
  fullName,
  task: { timeout },
  result: () => ({ state: "passed", errors: [] }),
  diagnostic: () => ({ duration }),
});

describe("cold timings: a measured run", () => {
  const file = "src/lib/__tests__/a.realdb.test.ts";
  const raceUrl = "postgresql://postgres:postgres@127.0.0.1:55442/concurrency_race_1881";
  let dir;
  let out;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "realdb-cold-timings-"));
    out = join(dir, "cold.jsonl");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Stands in for psql and for the Vitest child. The "child" drives the real
   * reporter against the live record `main` gave it: one hook, one test, and
   * `onTestRunEnd` only when the run is allowed to finish.
   */
  const fakeRunner = ({ finishes }) =>
    vi.fn((command, _args, options) => {
      if (command === "psql") return { status: 0 };
      vi.stubEnv("REALDB_COLD_TIMINGS_REPORT", options.env.REALDB_COLD_TIMINGS_REPORT);
      const reporter = new RealdbColdTimingsReporter();
      const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(3_700);
      reporter.onHookStart({ name: "beforeAll", entity: { id: "s1", type: "suite", fullName: "suite" } });
      reporter.onHookEnd({ name: "beforeAll", entity: { id: "s1", type: "suite", fullName: "suite" } });
      now.mockRestore();
      reporter.onTestCaseResult(testCase("suite > first", 1_234, 3_600_000));
      if (!finishes) return { status: null, signal: "SIGKILL", stderr: "Killed" };
      reporter.onTestRunEnd([], []);
      return { status: 0 };
    });

  const measure = (runner) => main(["--port", "55442", "--out", out, file], { runner, clearCaches: vi.fn() });
  const rows = () => readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const measured = {
    tests: [{ name: "suite > first", ms: 1_234, timeoutMs: null, state: "passed" }],
    hooks: [{ name: "beforeAll (suite)", ms: 3_700 }],
  };

  it("records a finished run with no error and removes the live record", () => {
    measure(fakeRunner({ finishes: true }));
    expect(rows()).toEqual([expect.objectContaining({ file, ...measured, errors: [] })]);
    expect(existsSync(`${out}.live.jsonl`)).toBe(false);
  });

  it("keeps what a run measured when it is cut off before onTestRunEnd", () => {
    measure(fakeRunner({ finishes: false }));
    expect(rows()).toEqual([
      expect.objectContaining({
        file,
        ...measured,
        errors: ["stopped before the run ended (exit SIGKILL), 1 tests and 1 hooks recorded: Killed"],
      }),
    ]);
    expect(summariseFile(rows()[0]).status).toBe("fail");
  });

  it("leaves each finished line on disk at once, readable with a torn last line", () => {
    const live = join(dir, "live.jsonl");
    vi.stubEnv("REALDB_COLD_TIMINGS_REPORT", live);
    new RealdbColdTimingsReporter().onTestCaseResult(testCase("suite > first", 1_234, 90_000));
    writeFileSync(live, '{"kind":"test","na', { flag: "a" });
    expect(readLiveRecord(live)).toEqual({
      tests: [{ name: "suite > first", ms: 1_234, timeoutMs: 90_000, state: "passed" }],
      hooks: [],
      errors: [],
      ended: false,
    });
  });

  it("moves a killed script's leftover live record aside before it resumes", () => {
    const leftover = `${JSON.stringify({ kind: "file", file })}\n${JSON.stringify({ kind: "test", name: "t", ms: 9 })}\n`;
    writeFileSync(`${out}.live.jsonl`, leftover);
    measure(fakeRunner({ finishes: true }));
    expect(readFileSync(`${out}.stopped.jsonl`, "utf8")).toBe(leftover);
    expect(rows()).toHaveLength(1);
  });

  // The builders are unit-tested above with a caller env passed in. This pins
  // that `main` hands each child the builder's result for the real process
  // env: `{ ...process.env }` at either call site would pass every other test.
  it("hands psql and the Vitest child exactly the scrubbed environment", () => {
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("DATABASE_URL", "postgresql://prod.example/club");
    vi.stubEnv("PGHOST", "prod.example");
    vi.stubEnv("NODE_OPTIONS", "--require ./x.js");
    const runner = fakeRunner({ finishes: true });
    measure(runner);
    const envOf = (command) => runner.mock.calls.filter((call) => call[0] === command).map((call) => call[2].env);
    expect(envOf("psql")).toEqual([
      { PATH: "/usr/bin", PGPASSWORD: "postgres" },
      { PATH: "/usr/bin", PGPASSWORD: "postgres" },
    ]);
    expect(envOf(process.execPath)).toEqual([
      {
        PATH: "/usr/bin",
        CI: "true",
        RUN_CONCURRENCY_RACE_TESTS: "1",
        DATABASE_URL: raceUrl,
        CONCURRENCY_RACE_DATABASE_URL: raceUrl,
        DATA_MIGRATION_VERIFICATION_DATABASE_URL: raceUrl,
        REALDB_COLD_TIMINGS_REPORT: `${out}.live.jsonl`,
      },
    ]);
  });
});

const test = (ms, overrides = {}) => ({ name: `test ${ms}`, ms, timeoutMs: null, state: "passed", ...overrides });
const timing = (overrides = {}) => ({ file: "src/a.realdb.test.ts", wallMs: 1_000, tests: [test(100)], hooks: [], errors: [], ...overrides });

describe("realdb cold timings: one file's verdict", () => {
  it("passes a quick file with no flags", () => {
    expect(summariseFile(timing())).toMatchObject({ status: "pass", flags: [], error: null });
  });

  it.each([
    [3_999, []],
    [4_000, ["test near 5 s"]],
    [5_000, ["test over 5 s"]],
  ])("judges a %i ms test on the default limit", (ms, flags) => {
    expect(summariseFile(timing({ tests: [test(ms)] })).flags).toEqual(flags);
  });

  it.each([
    [7_999, []],
    [8_000, ["hook near 10 s"]],
    [10_000, ["hook over 10 s"]],
  ])("judges a %i ms hook against the default hook limit", (ms, flags) => {
    expect(summariseFile(timing({ hooks: [{ name: "beforeAll (suite)", ms }] })).flags).toEqual(flags);
  });

  it("judges a test with its own limit against that limit, not the default", () => {
    const within = summariseFile(timing({ tests: [test(8_000, { timeoutMs: 60_000 })] }));
    expect(within.flags).toEqual([]);
    expect(within.slowestTest.ms).toBe(8_000);
    expect(within.slowestDefaultTest).toBeNull();

    const over = summariseFile(timing({ tests: [test(8_000, { timeoutMs: 6_000 })] }));
    expect(over.flags).toEqual(["test over its own timeout"]);
  });

  it("reports a file whose tests all skipped as a skip, with nothing timed", () => {
    const row = summariseFile(timing({ tests: [test(0, { state: "skipped" })] }));
    expect(row).toMatchObject({ status: "skip", slowestTest: null, flags: [] });
  });

  it("reports a failed test or a file-level error as a fail with an excerpt", () => {
    expect(summariseFile(timing({ tests: [test(10, { state: "failed" })] })).status).toBe("fail");
    const errored = summariseFile(timing({ tests: [], errors: ["x".repeat(1_000)] }));
    expect(errored.status).toBe("fail");
    expect(errored.error).toHaveLength(300);
  });
});

describe("realdb cold timings: the whole run", () => {
  const run = [
    timing({ file: "src/quick.realdb.test.ts", wallMs: 2_000, tests: [test(4_500)], hooks: [{ name: "beforeAll (q)", ms: 500 }] }),
    timing({ file: "src/own.realdb.test.ts", wallMs: 9_000, tests: [test(9_000, { timeoutMs: 60_000 })], hooks: [{ name: "beforeAll (o)", ms: 8_500 }] }),
    timing({ file: "src/skip.realdb.test.ts", wallMs: 1_000, tests: [test(0, { state: "skipped" })], quarantined: true }),
  ];

  it("sizes from the slowest default-limit test, not one with its own limit, and the slowest hook", () => {
    const summary = summariseTimings(run);
    expect(summary.maxDefaultTest).toMatchObject({ file: "src/quick.realdb.test.ts", ms: 4_500 });
    expect(summary.maxHook).toMatchObject({ file: "src/own.realdb.test.ts", ms: 8_500 });
    expect(summary.files.map((row) => row.file)).toEqual([
      "src/own.realdb.test.ts",
      "src/quick.realdb.test.ts",
      "src/skip.realdb.test.ts",
    ]);
    expect(summary.flagged.map((row) => row.file)).toEqual(["src/own.realdb.test.ts", "src/quick.realdb.test.ts"]);
  });

  it("renders one table row per file, marking quarantine and a test's own limit", () => {
    const table = renderTimingsTable(summariseTimings(run));
    expect(table.trim().split("\n")).toHaveLength(2 + run.length);
    expect(table).toContain("| `src/own.realdb.test.ts` | pass | 9.0 | 9.0 (own 60.0) | 8.5 beforeAll (o) | hook near 10 s |");
    expect(table).toContain("| `src/skip.realdb.test.ts` | skip (quarantined) |");
  });

  it.each([
    ["a backslash and a pipe", "beforeAll (a\\b|c)", "0.5 beforeAll (a\\\\b\\|c)"],
    ["a trailing backslash", "beforeAll x\\", "0.5 beforeAll x\\\\"],
    ["a backslash before a pipe", "beforeAll a\\|b", "0.5 beforeAll a\\\\\\|b"],
  ])("escapes a hook name with %s so the row keeps its six columns", (_label, name, rendered) => {
    const table = renderTimingsTable(
      summariseTimings([timing({ file: "src/esc.realdb.test.ts", tests: [test(100)], hooks: [{ name, ms: 500 }] })]),
    );
    const row = table.trim().split("\n")[2];
    expect(row).toContain(`| ${rendered} |`);
    // Unescaped pipes are the column separators: seven of them for six cells.
    expect(row.match(/(?<!\\)(?:\\\\)*\|/g)).toHaveLength(7);
  });
});

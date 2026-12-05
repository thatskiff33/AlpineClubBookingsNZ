import { describe, expect, it, vi } from "vitest";

import { main, parseArgs, psqlEnv, renderTimingsTable, summariseFile, summariseTimings, vitestEnv } from "./realdb-cold-timings.mjs";

describe("cold timings CLI safety", () => {
  it.each(["5432", "55441", "0", "65536", "55442/foo", "55442@remote"])('refuses port %s before running psql', (port) => {
    const runner = vi.fn();
    expect(() => main(["--port", port, "--out", "unused"], runner)).toThrow();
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

  it("keeps the caller's database settings and NODE_OPTIONS from the Vitest child", () => {
    const env = vitestEnv(raceUrl, "report.json", caller);
    expect(env.DATABASE_URL).toBe(raceUrl);
    expect(env).not.toHaveProperty("PGHOST");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(Object.values(env)).not.toContain(caller.DATABASE_URL);
  });

  it("passes an exact --max-old-space-size through", () => {
    expect(vitestEnv(raceUrl, "report.json", { ...caller, NODE_OPTIONS: "--max-old-space-size=6144" }).NODE_OPTIONS).toBe(
      "--max-old-space-size=6144",
    );
  });

  it.each(["--require ./x.js", "--max-old-space-size=6144 --inspect", " --max-old-space-size=6144"])(
    "drops NODE_OPTIONS %j",
    (nodeOptions) => {
      expect(vitestEnv(raceUrl, "report.json", { ...caller, NODE_OPTIONS: nodeOptions })).not.toHaveProperty("NODE_OPTIONS");
    },
  );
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

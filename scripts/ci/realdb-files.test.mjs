import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  UNMEASURED_FILE_SECONDS,
  dealRealdbShards,
  findRealdbFiles,
  parseRealdbShard,
  readQuarantine,
  realdbFilesForArgs,
  realdbFilesForShard,
  realdbFilesToRun,
} from "./realdb-files.mjs";
import { REALDB_FILE_SECONDS } from "./realdb-file-seconds.mjs";
import { meanRealdbSeconds, realdbSecondsFromLog, renderRealdbSecondsModule } from "./record-realdb-file-seconds.mjs";
import { CENSUS_TIMEOUT_MS } from "../../src/test/census-timeout.ts";

const script = path.join(import.meta.dirname, "realdb-files.mjs");
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const shardsOf = (files, total, seconds) => dealRealdbShards(files, total, seconds).map((shard) => shard.files);

// #5670: the real-PostgreSQL job runs as a matrix, each shard its share of the
// list. Every file must run in exactly one shard, whatever the shard count.
describe("realdb shards (#5670)", () => {
  it("parses <i>/<n> and refuses anything else, rather than running all files or none", () => {
    expect(parseRealdbShard("1/4")).toEqual({ index: 1, total: 4 });
    expect(parseRealdbShard("4/4")).toEqual({ index: 4, total: 4 });
    expect(parseRealdbShard("7/7")).toEqual({ index: 7, total: 7 });
    for (const bad of [undefined, "", "0/4", "5/4", "4", "1/0", "a/b", "1/4 ", " 1/4", "01/4", "1/04", "-1/4", "1.5/4", "1/1000", "2/4/4"]) {
      expect(() => parseRealdbShard(bad), String(bad)).toThrow(/Invalid realdb shard/);
    }
  });

  it("deals files with no measured time round-robin by name, whatever order they came in", () => {
    const files = ["e", "a", "d", "b", "c"];
    expect(shardsOf(files, 2)).toEqual([["a", "c", "e"], ["b", "d"]]);
    expect(shardsOf([...files].reverse(), 2)).toEqual(shardsOf(files, 2));
    expect(shardsOf(files, 1)).toEqual([["a", "b", "c", "d", "e"]]);
    // More shards than files: the deal stays complete; the extra shards are empty.
    expect(shardsOf(["b", "a"], 3)).toEqual([["a"], ["b"], []]);
  });

  it("deals by measured time, longest first, each to the lightest shard (ALP-1321)", () => {
    const seconds = { slow: 30, mid: 20, a: 5, b: 5, c: 5, d: 5, renamed: 500 };
    // slow goes to shard 1 and mid to shard 2, which then takes a and b; c goes to
    // shard 1 on the tie, and d to shard 2. "renamed" is a time for a file that is
    // gone, so it changes nothing.
    expect(dealRealdbShards(["mid", "d", "c", "slow", "b", "a"], 2, seconds)).toEqual([
      { files: ["c", "slow"], seconds: 35 },
      { files: ["a", "b", "d", "mid"], seconds: 35 },
    ]);
  });

  it("deals a file with no measured time as a slow one, so a new suite cannot quietly overfill a shard (ALP-1461)", () => {
    // MUTATION: dealt as 5 seconds, as before ALP-1461, both new suites join "mid" on one shard.
    const seconds = { slow: UNMEASURED_FILE_SECONDS + 1, mid: UNMEASURED_FILE_SECONDS - 10 };
    expect(shardsOf(["slow", "mid", "new-1", "new-2"], 2, seconds)).toEqual([["mid", "slow"], ["new-1", "new-2"]]);
    // Slow against the suites there are: nine in ten measured ones are quicker.
    const quicker = Object.values(REALDB_FILE_SECONDS).filter((s) => s < UNMEASURED_FILE_SECONDS);
    expect(quicker.length / Object.keys(REALDB_FILE_SECONDS).length).toBeGreaterThan(0.9);
  });

  it("splits the real list into disjoint shares that together are the whole list, for n = 1, 2, 3, 4, 5 and 7", () => {
    const files = realdbFilesToRun();
    expect(files.length).toBeGreaterThan(50);
    for (const total of [1, 2, 3, 4, 5, 7]) {
      const shards = Array.from({ length: total }, (_, i) => realdbFilesForShard({ index: i + 1, total }));
      expect(shards.flat().toSorted(), `n = ${total}`).toEqual(files);
      expect(new Set(shards.flat()).size, `n = ${total}: no file in two shards`).toBe(files.length);
      expect(shards.every((share) => share.length > 0), `n = ${total}: no empty shard`).toBe(true);
      // Stable: a second deal is the same.
      expect(Array.from({ length: total }, (_, i) => realdbFilesForShard({ index: i + 1, total })), `n = ${total}`).toEqual(shards);
    }
  }, CENSUS_TIMEOUT_MS);

  it("refuses a shard whose share would be empty, so vitest is never handed no paths", () => {
    const total = realdbFilesToRun().length + 1;
    expect(() => realdbFilesForShard({ index: total, total })).toThrow(new RegExp(`Realdb shard ${total}/${total} has no files`));
  }, CENSUS_TIMEOUT_MS);

  it("leaves only quarantined files out of the shards", () => {
    const listed = new Set(realdbFilesToRun());
    expect(findRealdbFiles().filter((file) => !listed.has(file))).toEqual(readQuarantine().sort());
  }, CENSUS_TIMEOUT_MS);

  it("reads its arguments: none for the whole list, --shard for one share, and nothing else", () => {
    expect(realdbFilesForArgs([])).toEqual(realdbFilesToRun());
    expect(realdbFilesForArgs(["--shard", "2/4"])).toEqual(realdbFilesForShard({ index: 2, total: 4 }));
    for (const bad of [["--shard"], ["--shard", "5/4"], ["--shard", "1/4", "extra"], ["2/4"], ["--shards", "2/4"], ["--job"], ["--job", ""], ["--job", "realdb-all"], ["--job", "advisory-lock-races", "extra"]]) {
      expect(() => realdbFilesForArgs(bad), bad.join(" ")).toThrow();
    }
  }, CENSUS_TIMEOUT_MS);

  it("prints a shard's share from the command line, and exits non-zero with no output on a bad or empty shard", () => {
    const all = run();
    expect(all.status).toBe(0);
    expect(all.stdout.trimEnd().split("\n")).toEqual(realdbFilesToRun());
    const second = run("--shard", "2/4");
    expect(second.status).toBe(0);
    expect(second.stdout.trimEnd().split("\n")).toEqual(realdbFilesForShard({ index: 2, total: 4 }));
    const empty = realdbFilesToRun().length + 1;
    for (const args of [["--shard", "0/4"], ["--shard", "5/4"], ["--shard"], ["--bogus"], ["--shard", `${empty}/${empty}`]]) {
      const result = run(...args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stdout, args.join(" ")).toBe("");
      expect(result.stderr, args.join(" ")).toMatch(/^realdb-files\.mjs: /);
    }
  }, CENSUS_TIMEOUT_MS);
});

describe("the recorder of the files' times (ALP-1461)", () => {
  const SHARD = "Real-PostgreSQL suites (1/5)";
  const line = (time, text, job = SHARD) => `${job}\tRun this shard's real-PostgreSQL suites\t2027-01-01T10:${time}.0000000Z ${text}`;
  const green = "\u001b[32m✓\u001b[39m";

  it("charges each finished file the time since the one before it, whatever Vitest printed", () => {
    const log = [
      line("00:00", "Running 4 real-PostgreSQL files (shard 1/5)"),
      line("00:20", ` ${green} src/a.realdb.test.ts \u001b[2m(\u001b[22m\u001b[2m8 tests\u001b[22m\u001b[2m)\u001b[22m\u001b[33m 18000\u001b[2mms\u001b[22m\u001b[39m`),
      line("00:20", `   ${green} a test that waited 4000ms`),
      // Vitest's figure includes the wait for a's turn on the database.
      line("00:50", " ✓ src/b.realdb.test.ts (1 test) 49000ms"),
      // A failed file is not timed, and its time is not charged to the next one.
      line("01:30", " ❯ src/failed.realdb.test.ts (3 tests | 1 failed) 90000ms"),
      line("01:33", " ✓ src/lib/c.realdb.test.ts (2 tests) 93000ms"),
      // Another shard keeps its own clock; its first file has no start line.
      line("00:30", " ✓ src/unknown.realdb.test.ts (2 tests) 1000ms", "Real-PostgreSQL suites (2/5)"),
      line("00:37", " ✓ src/d.realdb.test.ts (2 tests) 8000ms", "Real-PostgreSQL suites (2/5)"),
      // The data-migration job runs some of the same files on a database to itself.
      line("00:00", " ✓ src/a.realdb.test.ts (8 tests) 1000ms", "Data migration verification"),
      line("09:00", " ✓ src/a.realdb.test.ts (8 tests) 1000ms", "Data migration verification"),
    ].join("\n");
    expect(realdbSecondsFromLog(log)).toEqual({ "src/a.realdb.test.ts": 20, "src/b.realdb.test.ts": 30, "src/lib/c.realdb.test.ts": 3, "src/d.realdb.test.ts": 7 });
  });

  it("averages the runs that timed a file, drops files no shard runs, keeps the time of one no log finished, and names one with no time", () => {
    const runs = [{ a: 10, gone: 50, quick: 0.2 }, { a: 21, b: 7, quick: 0.1 }];
    expect(meanRealdbSeconds(runs, ["a", "b", "kept", "new", "quick"], { a: 99, kept: 12 })).toEqual({ seconds: { a: 16, b: 7, kept: 12, quick: 1 }, kept: ["kept"], untimed: ["new"] });
  });

  it("holds the committed file to the recorder's own layout and name order, so a hand-added entry goes where a refresh puts it", () => {
    const committed = readFileSync(path.join(import.meta.dirname, "realdb-file-seconds.mjs"), "utf8");
    const source = /^\/\/ Source: (.*)\.$/m.exec(committed)?.[1];
    expect(committed).toBe(renderRealdbSecondsModule(REALDB_FILE_SECONDS, source));
  });
});

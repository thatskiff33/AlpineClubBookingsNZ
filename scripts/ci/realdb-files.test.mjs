import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  OWN_JOB_FILES,
  RACE_PROTOCOL_JOB_ID,
  dealRealdbShard,
  findRealdbFiles,
  parseRealdbShard,
  readQuarantine,
  realdbFilesForArgs,
  realdbFilesForJob,
  realdbFilesForShard,
  realdbFilesToRun,
} from "./realdb-files.mjs";
import { CENSUS_TIMEOUT_MS } from "../../src/test/census-timeout.ts";

const script = path.join(import.meta.dirname, "realdb-files.mjs");
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const shardsOf = (files, total) =>
  Array.from({ length: total }, (_, i) => dealRealdbShard(files, { index: i + 1, total }));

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

  it("deals the sorted list round-robin, whatever order it was given in", () => {
    const files = ["e", "a", "d", "b", "c"];
    expect(shardsOf(files, 2)).toEqual([["a", "c", "e"], ["b", "d"]]);
    expect(shardsOf([...files].reverse(), 2)).toEqual(shardsOf(files, 2));
    expect(shardsOf(files, 1)).toEqual([["a", "b", "c", "d", "e"]]);
    // More shards than files: the deal stays complete; the extra shards are empty.
    expect(shardsOf(["b", "a"], 3)).toEqual([["a"], ["b"], []]);
  });

  it("splits the real list into disjoint shares that together are the whole list, for n = 1, 2, 3, 4 and 7", () => {
    const files = realdbFilesToRun();
    expect(files.length).toBeGreaterThan(50);
    for (const total of [1, 2, 3, 4, 7]) {
      const shards = Array.from({ length: total }, (_, i) => realdbFilesForShard({ index: i + 1, total }));
      expect(shards.flat().toSorted(), `n = ${total}`).toEqual(files);
      expect(new Set(shards.flat()).size, `n = ${total}: no file in two shards`).toBe(files.length);
      expect(shards.every((share) => share.length > 0), `n = ${total}: no empty shard`).toBe(true);
      // Round-robin keeps the shares within one file of each other.
      const sizes = shards.map((share) => share.length);
      expect(Math.max(...sizes) - Math.min(...sizes), `n = ${total}`).toBeLessThanOrEqual(1);
      // Stable: a second deal is the same.
      expect(Array.from({ length: total }, (_, i) => realdbFilesForShard({ index: i + 1, total })), `n = ${total}`).toEqual(shards);
    }
  }, CENSUS_TIMEOUT_MS);

  it("refuses a shard whose share would be empty, so vitest is never handed no paths", () => {
    const total = realdbFilesToRun().length + 1;
    expect(() => realdbFilesForShard({ index: total, total })).toThrow(new RegExp(`Realdb shard ${total}/${total} has no files`));
  }, CENSUS_TIMEOUT_MS);

  // ALP-1137: a file a required job of its own runs is in no shard, and only there.
  it("leaves an own-job file, and nothing else but the quarantine, out of the shards", () => {
    const own = OWN_JOB_FILES.map(({ file }) => file);
    expect(own).toContain("src/lib/__tests__/concurrency-lock-races.realdb.test.ts");
    const run = new Set(realdbFilesToRun());
    expect(findRealdbFiles().filter((file) => !run.has(file))).toEqual([...own, ...readQuarantine()].toSorted());
    const protocol = OWN_JOB_FILES.filter(({ job }) => job === RACE_PROTOCOL_JOB_ID).map(({ file }) => file);
    expect(realdbFilesForJob(RACE_PROTOCOL_JOB_ID)).toEqual(protocol);
  }, CENSUS_TIMEOUT_MS);

  it("reads its arguments: none for the whole list, --shard for one share, --job for one job's files, and nothing else", () => {
    expect(realdbFilesForArgs([])).toEqual(realdbFilesToRun());
    expect(realdbFilesForArgs(["--shard", "2/4"])).toEqual(realdbFilesForShard({ index: 2, total: 4 }));
    expect(realdbFilesForArgs(["--job", RACE_PROTOCOL_JOB_ID])).toEqual(realdbFilesForJob(RACE_PROTOCOL_JOB_ID));
    // A job with no file of its own is refused, never an empty list a check would pass.
    for (const bad of [["--shard"], ["--shard", "5/4"], ["--shard", "1/4", "extra"], ["2/4"], ["--shards", "2/4"], ["--job"], ["--job", ""], ["--job", "realdb-all"], ["--job", RACE_PROTOCOL_JOB_ID, "extra"]]) {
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

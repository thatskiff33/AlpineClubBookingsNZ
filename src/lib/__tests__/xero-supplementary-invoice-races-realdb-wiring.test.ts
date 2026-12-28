import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1125: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the supplementary invoice races' real-database proof stays wired into CI (ALP-1125)", () => {
  it("is run against a real database by the PostgreSQL shards and the kept-change list", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-supplementary-invoice-races.realdb.test.ts");
    expect(read("scripts/ci/kept-change-realdb.sh")).toMatch(
      /^ {2}src\/lib\/__tests__\/xero-supplementary-invoice-races\.realdb\.test\.ts$/m,
    );
  });

  it("still holds every overlap the invariant names", () => {
    const suite = read("src/lib/__tests__/xero-supplementary-invoice-races.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const title of [
      "share settles while the retry is held at Xero",
      "share settles while a combined invoice's retry is held at Xero",
      "share settles between the plan and the retry's row",
      "two equal requests by two overlapping drains",
      "late-capture requeue loses to a larger share",
      "stale reset during a slow send",
      "reset before the gate",
      "reset after the gate",
      "and then a late timeout",
      "a share settles beside money an officer marked",
      "share's enqueue wait for the change's key at once",
      "a late capture beside an attempt marked non-replayable",
    ]) {
      expect(suite).toContain(title);
    }
  });
});

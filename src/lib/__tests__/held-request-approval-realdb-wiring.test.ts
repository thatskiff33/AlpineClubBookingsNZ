import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1374: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const SUITE = "src/lib/__tests__/held-request-approval.realdb.test.ts";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the held request approval real-database proof stays wired into CI (ALP-1374)", () => {
  it("runs in a required PostgreSQL shard, is listed by the kept-change check, and keeps its same, smaller and larger parties", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain(SUITE);
    const suite = read(SUITE);
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("is approved though four others were overbooked after the quote was sent");
    expect(suite).toContain("a smaller party is approved on an overbooked lodge");
    expect(suite).toContain("a larger party is refused on an overbooked lodge");
  });
});

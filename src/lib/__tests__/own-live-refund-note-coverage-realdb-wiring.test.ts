import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4265: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the own-live refund-note coverage real-database proof stays wired into CI (#4265)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/own-live-refund-note-coverage.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/own-live-refund-note-coverage.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a refund request's own note resolved by hand covers nothing, live or voided");
    expect(suite).toContain("is undone, not a spare");
    expect(suite).toContain("a close row completed as covered by another refund's note counts nothing of its own");
    expect(suite).toContain("the hand-made answer refuses a note a row resolved by hand records");
  });
});

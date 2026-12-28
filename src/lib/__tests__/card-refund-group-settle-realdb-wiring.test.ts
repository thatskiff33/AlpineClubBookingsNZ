import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4851: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the group card-refund settlement proof stays wired into CI (#4851)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/card-refund-group-settle.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/card-refund-group-settle.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("one row, one winner");
    expect(suite).toContain("a re-arm's first attempt finds the refund Stripe already holds");
  });
});

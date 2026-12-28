import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4858: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("#4858: the superseded refund hold proof stays wired into CI", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/superseded-refund-another-door-hold.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/superseded-refund-another-door-hold.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const proof of [
      "the issue's race: another door's refund recorded while the runner's preflight waits for the Payment row holds the row, nothing sent; that refund failing later is owed once, on a row of its own",
      "another door's refund made before the row was raised is only taken off the ask (#4699): the rest is sent",
    ]) {
      expect(suite).toContain(proof);
    }
  });
});

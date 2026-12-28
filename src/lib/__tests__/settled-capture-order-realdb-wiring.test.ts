import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4177: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the settled-capture order real-database proof stays wired into CI (#4177)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/settled-capture-order.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/settled-capture-order.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("regression pin: captures created apart, the later one first in the heap");
    expect(suite).toContain("proof: captures tied on createdAt, the later one first in the heap");
    expect(suite).toContain("the Xero reader counts a superseded refund until it SUCCEEDED and a cancel only while in flight");
  });
});

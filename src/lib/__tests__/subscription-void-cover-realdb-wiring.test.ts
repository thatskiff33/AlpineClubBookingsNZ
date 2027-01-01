import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";

/** ALP-1396: the required PostgreSQL shards run these proofs with the race flag set. */
const SUITE = "src/lib/__tests__/subscription-void-cover.realdb.test.ts";

describe("the voided bill's real-database proof stays wired into CI (ALP-1396)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    const suite = readFileSync(resolve(__dirname, "../../..", SUITE), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("stops being owed when it is voided beside the family's $300");
    expect(suite).toContain("when the $115 is voided first and the $300 raised by hand later");
    expect(suite).toContain("brings the debt back once when the $300 is voided too");
    expect(suite).toContain("two looks at once clear it once, and two at once bring it back once");
  });
});

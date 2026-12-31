import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";

/** ALP-1343: the required PostgreSQL shards run these proofs with the race flag set. */
const SUITE = "src/lib/__tests__/subscription-second-live-invoice.realdb.test.ts";

describe("the second live invoice's real-database proof stays wired into CI (ALP-1343)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    const suite = readFileSync(resolve(__dirname, "../../..", SUITE), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("holds the family after the worker and after the next check, and tells an officer once");
    expect(suite).toContain("a check that read the family's invoice before the worker, and saved it after, loses neither invoice");
    expect(suite).toContain("one email, whatever goes wrong with the send");
    expect(suite).toContain("nothing is recorded, and the family is billed as before");
  });
});

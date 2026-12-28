import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4356: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the shared operation row's real-database proof stays wired into CI (#4356)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-shared-operation-outcome.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/xero-shared-operation-outcome.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toMatch(/^const RUN = process\.env\.RUN_CONCURRENCY_RACE_TESTS === "1";$/m);
    expect(suite).toMatch(/^\(RUN \? describe : describe\.skip\)\($/m);
    expect(suite).toContain("W succeeds, then L fails on W's row: the row stays SUCCEEDED");
    expect(suite).toContain("L succeeds first, then W fails");
    expect(suite).toContain("W fails, then L succeeds: the success replaces the failure");
    expect(suite).toContain("a late failure never lands on a PARTIAL repair's claim");
    expect(suite).toContain("a late failure never lands on a refund-note repair's claim");
    expect(suite).toContain("a PARTIAL completion after a SUCCEEDED on the same row is refused");
  });
});

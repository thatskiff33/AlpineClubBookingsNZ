import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #3980: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the primary invoice edit-race proof stays wired into CI (#3980)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/primary-invoice-edit-race.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/primary-invoice-edit-race.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a price increase committed mid-create is billed once");
    expect(suite).toContain("a reduction committed mid-create raises one Xero Operations task");
    expect(suite).toContain("an edit arriving while the link's save holds the Payment row is refused whole");
    expect(suite).toContain("the link's save queues behind an edit that has claimed");
  });
});

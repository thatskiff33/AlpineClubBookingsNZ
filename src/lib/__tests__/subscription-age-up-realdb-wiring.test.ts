import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #5190: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the age-up real-database proof stays wired into CI (#5190)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/subscription-age-up.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/subscription-age-up.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("one run raises a part-season charge, a top-up and a credit");
    expect(suite).toContain("a top-up holds its member back only once its invoice is issued and unpaid");
    expect(suite).toContain("a voided top-up is named, not raised again");
    expect(suite).toContain("the unique key refuses a second adjustment for one member and season");
    expect(suite).toContain("two credit workers on one adjustment grant one credit lot");
    // #5667: the case that runs the whole club with another suite's member in the database.
    expect(suite).toContain("a member another suite left behind raises an exception in the whole-club run");
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #5190: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the liability opt-in real-database proof stays wired into CI (#5190)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/subscription-liability-opt-in.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/subscription-liability-opt-in.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("opting in flips only the untouched and the covered-then-released row");
    expect(suite).toContain("the preview's stale-record list is exactly the rows saving the rule resets");
    expect(suite).toContain("confirm queued first");
    expect(suite).toContain("save queued first");
    expect(suite).toContain("the SQL date-of-birth check agrees with the TS rule");
  });
});

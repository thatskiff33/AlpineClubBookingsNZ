import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the unpaid edit change-fee proof stays wired into CI (#4661)", () => {
  it("runs in a required PostgreSQL shard and run by the sandbox's kept-change check", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts");
    const sandboxCheck = readFileSync(resolve(REPO_ROOT, "scripts/ci/kept-change-realdb.sh"), "utf8");
    expect(sandboxCheck).toContain("src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("before its invoice: the price changes and no late-notice fee is recorded");
    expect(suite).toContain("after its invoice: a price increase is invoiced without a fee");
    expect(suite).toContain("a card booking still at its pay step gains no fee");
    expect(suite).toContain("before a card booking's pay step: no fee-only payment row is opened");
    expect(suite).toContain("an unpaid whole-lodge booking keeps no payment row and no fee");
    expect(suite).toContain("a paid booking still records the policy fee once");
    expect(suite).toContain("a booking credit settled in full, paid from %s");
    expect(suite).toContain("records the fee on its payment once when %s");
    expect(suite).toContain("moved for the fee alone");
  });
});

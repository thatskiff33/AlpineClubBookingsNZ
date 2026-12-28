import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the abandoned inbound operation's real-database proof stays wired into CI (INV-INT-038)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-inbound-abandoned-operation.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-inbound-abandoned-operation.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("of two attempts racing to take one abandoned row over, exactly one wins");
    expect(suite).toContain("a takeover racing an officer's Mark failed");
    expect(suite).toContain("refuses the abandoned attempt's late success and late failure");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Abandoned inbound Xero reconcile operation (INV-INT-038)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the stale inbound event takeover's real-database proof stays wired into CI (INV-INT-039)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-inbound-stale-event-takeover.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-inbound-stale-event-takeover.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("one automatic run applies the stuck event");
    expect(suite).toContain("of two automatic runs racing over one stuck event, it is applied exactly once");
    expect(suite).toContain("leaves an event still inside the lease alone");
    expect(suite).toContain("stops retaking an event past the dead-attempt cap");
    expect(suite).toContain("of two takeovers racing over one stuck event");
    expect(suite).toContain("a takeover never resets a live or reclaimed event");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Stale PROCESSING Xero inbound event takeover (INV-INT-039)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

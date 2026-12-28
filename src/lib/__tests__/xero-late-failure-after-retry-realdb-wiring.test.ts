import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4673: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the late failure's real-database proof stays wired into CI (#4673)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-late-failure-after-retry.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-late-failure-after-retry.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("MUTATION: stall, reset, Retry queues the row, then the stalled create fails");
    expect(suite).toContain("MUTATION: stall, reset, Retry, the queued run fails under its own claim, then the stalled create fails");
    expect(suite).toContain("then the stalled run meets a cooldown - the queued run's FAILED row is not given back");
    expect(suite).toContain("then the stalled handler self-fails - the row stays CANCELLED");
    // #4686: the late CANCELLED and PARTIAL on the Retry's queued row.
    expect(suite).toContain("MUTATION (#4686): stall, reset, Retry queues the row, then a late CANCELLED");
    expect(suite).toContain("MUTATION (#4686): stall, reset, Retry queues the row, then a late PARTIAL");
    expect(suite).toContain("control (#4686): stall, reset, no Retry, then a late PARTIAL");
    expect(suite).toContain("markStaleRunningXeroOperationFailed");
    expect(suite).toContain("retryXeroSyncOperation");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Late failure after an in-place Retry (#4673)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4680: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the organiser run claim check's real-database proof stays wired into CI (#4680)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/organiser-run-claim-check.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/organiser-run-claim-check.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("record, stall, reset, Resolve, then wake: no allocation or payment");
    expect(suite).toContain("record, stall, reset with no officer action, then wake");
    expect(suite).toContain("record, stall, reset, Retry queued, then wake");
    expect(suite).toContain("stall in the invoice read before the void, reset, Resolve, then wake: the invoice is not voided");
    expect(suite).toContain("markStaleRunningXeroOperationFailed");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Organiser run claim check (#4680)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

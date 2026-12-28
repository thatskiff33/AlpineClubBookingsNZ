import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4223: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the canonical refund-note void race's real-database proof stays wired into CI (#4223)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-canonical-refund-note-void-race.realdb.test.ts");
    const suite = stripComments(readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/xero-canonical-refund-note-void-race.realdb.test.ts"),
      "utf8",
    ));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a retry that read the canonical note as live, then waited on the inbound void, keeps the void: inactive, status kept, pointer released (race)");
    expect(suite).toContain("a retry queued on the void's Payment row keeps the void and leaves the pointer clear (race)");
    expect(suite).toContain("a statusless retry keeps a stored void without waiting on a Payment row a Payment-first writer already holds (race)");
    expect(suite).toContain("pg_blocking_pids");
    expect(suite).toContain("a retry with no mirror waits for an inbound %s first insertion and keeps it inactive (race)");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Canonical refund-note void")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

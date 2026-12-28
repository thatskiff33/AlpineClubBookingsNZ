import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4655: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the organiser late note's real-database proof stays wired into CI (#4655)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/organiser-late-note-after-reset.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/organiser-late-note-after-reset.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("MUTATION: reset with no resolve, then the late success");
    expect(suite).toContain("MUTATION: reset, then Retry queues the row, then the late success");
    expect(suite).toContain("MUTATION: reset, resolve by hand, then the late success");
    expect(suite).toContain("MUTATION: reset, Retry running its own create, then the first run's late success");
    expect(suite).toContain("markStaleRunningXeroOperationFailed");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Organiser late note after reset (#4655)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

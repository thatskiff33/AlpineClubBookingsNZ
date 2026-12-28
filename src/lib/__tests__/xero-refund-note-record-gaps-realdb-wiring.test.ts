import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4656: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the refund-note record gaps' real-database proof stays wired into CI (#4656)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-refund-note-record-gaps.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-refund-note-record-gaps.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("MUTATION: two records of one note on two rows - the second queues on the Payment row");
    expect(suite).toContain("MUTATION: a record behind a Payment row held past Prisma's 5s default still records");
    expect(suite).toContain("MUTATION: a record behind a Payment row held past its whole budget records nothing and fails nothing - the row stays RUNNING with only the #4688 fence code");
    expect(suite).toContain("MUTATION (S2): a queued retry whose record loses its wait behind a long Payment hold fails its REQUEUE row naming the note");
    expect(suite).toContain("pg_blocking_pids");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Refund-note record gaps (#4656)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4426: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the late refund note's real-database proof stays wired into CI (#4426)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-late-refund-note-after-resolve.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-late-refund-note-after-resolve.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("MUTATION: reset, resolve by hand with note A, then the stalled run returns note B - A stays recorded and linked, B is alerted once and never linked or settled");
    expect(suite).toContain("control: a reset with no resolve");
    expect(suite).toContain("MUTATION: the officer resolved with B itself");
    expect(suite).toContain("MUTATION: a plain resolve recorded no note");
    expect(suite).toContain("race, canonical note: the create's record holding the Payment row makes the resolve's claim wait on it");
    expect(suite).toContain("race, per-refund note (no pointer): the resolve's claim still waits on the Payment row");
    expect(suite).toContain("pg_blocking_pids");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Late refund note after resolve (#4426)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

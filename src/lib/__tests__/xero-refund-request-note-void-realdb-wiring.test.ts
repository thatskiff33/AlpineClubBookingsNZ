import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4195: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the voided refund-request note's real-database proof stays wired into CI (#4195)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-refund-request-note-void.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/xero-refund-request-note-void.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("the inbound void writes the mirror inactive and moves no money; no retry re-raises it, and a re-raise takes a fresh note, never the voided one");
    expect(suite).toContain("a retry's status-less link write that waited on an inbound void keeps the void: inactive, status kept (race)");
    expect(suite).toContain("pg_blocking_pids");
  });
});

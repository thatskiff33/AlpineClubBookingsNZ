import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4690: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("#4690: the superseded refund notice proof stays wired into CI", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/superseded-refund-notice-once.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/superseded-refund-notice-once.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const proof of [
      "the issue's sequence: a stalled attempt refunds and loses its close to the reaper, the next claim closes - one email, one alert, and a second run adds nothing",
      "the next claim's half: an attempt that recorded its refund and stalled before its notice",
      "another door's refund (a cancellation's) brings the row to nothing outstanding: closed with no notice",
    ]) {
      expect(suite).toContain(proof);
    }
  });
});

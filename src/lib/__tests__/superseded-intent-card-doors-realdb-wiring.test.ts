import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4300: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("INV-PAY-138: the superseded-intent card-doors real-database proof stays wired into CI (#4300)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/superseded-intent-card-doors.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/superseded-intent-card-doors.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const door of [
      "the confirm door: Stripe was down for the edit's cancel",
      "the confirm door after the webhook already handed the capture to its refund",
      "the webhook after the cancel worker's retry lost to the capture",
      "the pay step's reload, holding the superseded capture",
      "the /pay link's reload, holding the superseded capture",
      "the settle itself, under lock(1)",
      "never hands out a superseded intent's secret again once the price is back at its amount",
    ]) {
      expect(suite).toContain(door);
    }
  });
});

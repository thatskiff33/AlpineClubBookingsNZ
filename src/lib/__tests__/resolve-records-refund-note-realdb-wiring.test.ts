import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4421: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the resolve-records-refund-note real-database proof stays wired into CI (#4421)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/resolve-records-refund-note.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/resolve-records-refund-note.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a resolve records the note it was given; the hand-made answer then refuses that note");
    expect(suite).toContain("once the hand-made answer records the note, a resolve offering it is refused");
    expect(suite).toContain("a resolve arriving while the answer holds its locks past its guard waits on lock(1), then refuses");
    expect(suite).toContain("an answer arriving while the resolve holds lock(1) past its checks waits, then refuses");
    expect(suite).toContain("once Xero voids the note a resolve recorded, the link records the void");
    expect(suite).toContain("once the row's retry made CN-0200, a resolve with a hand-made note for the same $200 is refused");
  });
});

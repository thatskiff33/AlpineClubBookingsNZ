import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1052: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the late-capture held-back doors real-database proof stays wired into CI (ALP-1052)", () => {
  it("runs in a required PostgreSQL shard, is listed by the kept-change check, and runs both doors", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts");
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain("src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts");
    const suite = read("src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("is held for a treasurer, and nothing is sent over the owed cents");
    expect(suite).toContain("the confirmed refund sends nothing and the action fails naming that refund");
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #5343: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the late-capture card refund note cap real-database proof stays wired into CI (#5343)", () => {
  it("runs in a required PostgreSQL shard and listed by the kept-change check, and runs the door and the enqueue", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts");
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain("src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts");
    const suite = read("src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a $60 note queued before the cap is sent at $50 through charge.refunded, and a replay adds nothing");
    expect(suite).toContain("the enqueue holds a $60 ask on r2 to what the receipt left, $50");
  });
});

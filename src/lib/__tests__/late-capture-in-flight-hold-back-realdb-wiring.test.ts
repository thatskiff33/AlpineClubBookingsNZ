import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ALP-1054: the real-PostgreSQL proof that a late-capture refund in flight holds its charge back from another door's
 * card plan self-skips without `RUN_CONCURRENCY_RACE_TESTS`, and CI reaches it only because the race harness imports
 * it and the kept-change check lists it. Lose either and the proof silently becomes a no-op while every suite stays
 * green, so both edges are pinned here, as ALP-1052's wiring test pins its own.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the late-capture in-flight hold-back real-database proof stays wired into CI (ALP-1054)", () => {
  it("is imported by the race harness and listed by the kept-change check, and runs the appeal case", () => {
    expect(read("src/lib/__tests__/concurrency-lock-races.realdb.test.ts")).toContain('import "./late-capture-in-flight-hold-back.realdb.test";');
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain("src/lib/__tests__/late-capture-in-flight-hold-back.realdb.test.ts");
    const suite = read("src/lib/__tests__/late-capture-in-flight-hold-back.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("an appeal approved while the late capture's refund is out plans past its reserved cents, and nothing is left owed");
  });
});

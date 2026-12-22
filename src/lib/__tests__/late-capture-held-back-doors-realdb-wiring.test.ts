import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ALP-1052: the real-PostgreSQL proof that the change payment's and the Xero repair's late-capture refunds read what
 * other open card refunds owe self-skips without `RUN_CONCURRENCY_RACE_TESTS`, and CI reaches it only because the
 * race harness imports it and the kept-change check lists it. Lose either and the proof silently becomes a no-op
 * while every suite stays green, so both edges are pinned here, as #5343's wiring test pins its own.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the late-capture held-back doors real-database proof stays wired into CI (ALP-1052)", () => {
  it("is imported by the race harness and listed by the kept-change check, and runs both doors", () => {
    expect(read("src/lib/__tests__/concurrency-lock-races.realdb.test.ts")).toContain('import "./late-capture-held-back-doors.realdb.test";');
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain("src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts");
    const suite = read("src/lib/__tests__/late-capture-held-back-doors.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("is held for a treasurer, and nothing is sent over the owed cents");
    expect(suite).toContain("the confirmed refund sends nothing and the action fails naming that refund");
  });
});

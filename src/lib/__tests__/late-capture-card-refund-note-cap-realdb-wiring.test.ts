import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #5343: the real-PostgreSQL proof that a late capture's per-refund notes stay
 * within its capped receipt self-skips without `RUN_CONCURRENCY_RACE_TESTS`, and
 * CI reaches it only because the race harness imports it and the kept-change
 * check lists it. Lose either and the proof silently becomes a no-op while every
 * suite stays green - so both edges are pinned here, as
 * `late-capture-own-charge-refund-realdb-wiring.test.ts` pins #4131's.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the late-capture card refund note cap real-database proof stays wired into CI (#5343)", () => {
  it("is imported by the race harness and listed by the kept-change check, and runs the door and the enqueue", () => {
    expect(read("src/lib/__tests__/concurrency-lock-races.realdb.test.ts")).toContain('import "./late-capture-card-refund-note-cap.realdb.test";');
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain("src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts");
    const suite = read("src/lib/__tests__/late-capture-card-refund-note-cap.realdb.test.ts");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a $60 note queued before the cap is sent at $50 through charge.refunded, and a replay adds nothing");
    expect(suite).toContain("the enqueue holds a $60 ask on r2 to what the receipt left, $50");
  });
});

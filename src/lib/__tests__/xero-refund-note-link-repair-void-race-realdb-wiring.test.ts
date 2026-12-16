import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Sekreton ALP-923: the real-PostgreSQL proof that the #2901 refund-note link
 * repair never points a payment at a note voided while it runs self-skips
 * without `RUN_CONCURRENCY_RACE_TESTS`, and hosted CI reaches it only because
 * the race harness imports it. Lose that import and the proof silently becomes
 * a no-op while every suite stays green - so the edge is pinned here, as
 * `xero-refund-repair-lost-claim-void-realdb-wiring.test.ts` pins #4279's.
 */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the refund-note link repair's void-race proof stays wired into CI (ALP-923)", () => {
  it("is imported by the race harness CI runs against a real database", () => {
    const harness = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"),
      "utf8",
    );
    expect(harness).toContain('import "./xero-refund-note-link-repair-void-race.realdb.test";');
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/xero-refund-note-link-repair-void-race.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a void of the newest live note that holds the Payment row while the repair starts leaves no pointer to it (race)");
  });
});

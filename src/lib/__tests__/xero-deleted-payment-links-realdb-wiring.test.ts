import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4531: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the deleted-payment link retire's real-database proof stays wired into CI (#4531)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-deleted-payment-links.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-deleted-payment-links.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("retires the deleted payment's link, keeps the replacement, and a replay changes nothing");
    expect(suite).toContain("a payload without Payments retires nothing and asks Xero nothing");
    expect(suite).toContain("the guarded write keeps a concurrent writer's metadata");
    expect(suite).toContain("a candidate Xero could not answer for is marked, and the scheduled re-check retires it");
    expect(suite).toContain("the backfill's --apply retires through the same write, once");
    expect(suite).toContain("a PARTIAL invoice operation on the payment holds the retire back until it completes");
    expect(suite).toContain("a FAILED REQUEUE row that can never run again holds nothing back");
    expect(suite).toContain("two re-checks at once claim the slot once and ask Xero once");
  });
});

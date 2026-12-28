import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4215: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the bank-transfer request-cash recount real-database proof stays wired into CI (#4215)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-bt-repair-request-cash.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/xero-bt-repair-request-cash.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a canonical-note reconcile keeps the request's $50 beside the note's $100");
    expect(suite).toContain("keeps it while the request's note is still queued, and after Xero voids it");
    expect(suite).toContain("the canonical note voided: the recount keeps the payment's detail for the nightly follow-up (#4162)");
    expect(suite).toContain("a payment an earlier release recounted too low is put right by a replay of its canonical note");
    expect(suite).toContain("a request paid back before the booking had an invoice");
  });
});

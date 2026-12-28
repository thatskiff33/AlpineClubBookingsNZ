import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4491: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("INV-ADDPAY-052: the credit-release merge proof stays wired into CI (#4491)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/credit-release-merge-into-edit.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/credit-release-merge-into-edit.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const proof of [
      "merges: one request for both, the edit's invoice follows it, and the one card payment is recorded against both invoices, once",
      "waits where the edit's invoice cannot follow yet, and asks for the release alone once the edit is paid",
      "waits where the edit's invoice cannot follow yet, and asks for the release alone once the edit is withdrawn",
      "the edit paid between the release's read and its claim: the claim refuses, nothing is superseded, and the retry asks for the release alone",
      "the edit withdrawn between the release's read and its claim: the claim refuses, and the retry asks for the release alone",
    ]) {
      expect(suite).toContain(proof);
    }
  });
});

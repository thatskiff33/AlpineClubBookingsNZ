import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the unlinked Internet Banking fee-ask proof stays wired into CI (#5288)", () => {
  it("runs in a required PostgreSQL shard and run by the sandbox's kept-change check", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts");
    const sandboxCheck = readFileSync(resolve(REPO_ROOT, "scripts/ci/kept-change-realdb.sh"), "utf8");
    expect(sandboxCheck).toContain("src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a fee-only date move sends the Internet Banking ask and raises the primary invoice");
    expect(suite).toContain("the batch door asks for the fee the same way");
    expect(suite).toContain("the primary invoice raised later bills the fee once, and its gap check queues nothing");
    expect(suite).toContain("with the Xero module off the member is still asked, and nothing is queued for Xero");
    // ALP-1069: the edit saved without emailing the member.
    expect(suite).toContain("door sends one payment request for the net due, and Xero emails nothing");
    expect(suite).toContain("a create running at the edit, that fails and is retried, sends no second request");
    expect(suite).toContain("NEVER A STALE AMOUNT");
  });
});

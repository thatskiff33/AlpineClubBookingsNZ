import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";

/** #4521 (ALP-1421): the required PostgreSQL shards run the trial's proof for old subscription bills and joining fees, with the race flag set. */
const SUITE = "src/lib/__tests__/member-money-back-post-subscriptions.realdb.test.ts";

describe("the old subscription bills trial's real-database proof stays wired into CI (#4521 part 4a)", () => {
  it("runs in a required PostgreSQL shard, with each guard's own case in it", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    const suite = readFileSync(resolve(__dirname, "../../..", SUITE), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const title of [
      "voided and billed again, part paid, the rest let off: the season is owed once",
      "the newer bill is already in the journal: the old voided one is taken out when it is copied in",
      "a past season's voided duplicate that the family's invoice covers is cleared",
      "one bill of a family's season cannot be proved: none of them is posted",
      "the bills are read again under their locks",
      "refuses a file read from another Xero organisation",
      "two runs give one report, no table is changed by either, and Xero is asked nothing",
      "the same accounts as the fee lived through the app",
    ]) expect(suite).toContain(title);
  });

  it("the seed gate runs the trial's subscription part and requires it to leave nothing out", () => {
    const gate = readFileSync(resolve(__dirname, "../../..", "scripts/booking-ledger-seed-gate.sh"), "utf8");
    // Everything that is not ready or already posted ends the gate with status 1.
    expect(gate).toMatch(/membershipOut = membership\.outcomes\.filter\(\(outcome\) => !\["SEASON_READY", "SEASON_ALREADY_POSTED", "FEE_READY"\]\.includes\(outcome\.kind\)\);\n\s*if \(membershipOut\.length > 0\) \{\n[^}]*\$\{[^}]*\}[^}]*process\.exit\(1\);\n\s*\}/);
  });
});

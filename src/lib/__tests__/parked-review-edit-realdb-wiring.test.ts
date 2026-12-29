import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1276: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const SUITE = "src/lib/__tests__/parked-review-edit.realdb.test.ts";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the parked review edit real-database proof stays wired into CI (ALP-1276)", () => {
  it("runs in a required PostgreSQL shard, is listed by the kept-change check, and asks for the park, the taken payment and the old rows", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain(SUITE);
    const suite = read(SUITE);
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("%s: beds kept, no payment offered, then approved and payable");
    expect(suite).toContain("is not recorded over a decline whose cancel is still to commit, and goes back once it has");
    expect(suite).toContain("is recorded when the park commits first and the payment settles behind it");
    expect(suite).toContain("is refused at every saved-card door, and no card is charged");
    // The review's fixes: account credit, the pay page's own confirm, a group
    // joiner, a child added with no agreed adult, and beds a park would take.
    expect(suite).toContain("keeps an open card page that already asks for the price less the credit");
    expect(suite).toContain("is recorded by the member's own page while the booking is parked, and only once");
    expect(suite).toContain("is not emailed to pay when a paid group leaves it behind, and is asked once an officer approves");
    expect(suite).toContain("adding a child while the only adult has still to agree");
    expect(suite).toContain("taking the only adult off a booking that holds no beds");
  });
});

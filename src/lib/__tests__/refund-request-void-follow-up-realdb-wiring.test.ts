import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4391: the required PostgreSQL shards run these proofs with the race flag set. */
const SUITE = "src/lib/__tests__/refund-request-void-follow-up.realdb.test.ts";

describe("the refund-request void follow-up's real-database proof stays wired into CI (#4391)", () => {
  it("runs in a required PostgreSQL shard, with the cases the owner's option C rests on", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    const suite = readFileSync(resolve(__dirname, "../../..", SUITE), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const title of [
      "MUTATION (first night): ",
      "MUTATION (one fails): ",
      "MUTATION (the split): ",
      "MUTATION (no heal): ",
      "two runs at once: one undo, one follow-up; the lost claim moves nothing",
      "MUTATION (linked twice): ",
      "MUTATION (the other row): ",
      "MUTATION (fresh note): ",
      "MUTATION (locked period): ",
      "MUTATION (hand-made): ",
      "MUTATION (recount): ",
    ]) expect(suite).toContain(`it("${title}`);
  });
});

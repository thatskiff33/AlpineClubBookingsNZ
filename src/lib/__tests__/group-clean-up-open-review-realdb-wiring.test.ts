import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1350: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const SUITE = "src/lib/__tests__/group-clean-up-open-review.realdb.test.ts";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the group clean-up open review real-database proof stays wired into CI (ALP-1350)", () => {
  it("runs in a required PostgreSQL shard, is listed by the kept-change check, and asks for the kept place, what ends the wait and the race", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain(SUITE);
    const suite = read(SUITE);
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a confirmed joiner gives their bed back and keeps their place: %s");
    expect(suite).toContain("a joiner with no review open is cancelled as before");
    expect(suite).toContain("no answer by the end of check-in day: the next run cancels them, and their history says why");
    expect(suite).toContain("a member who adds an adult has 48 hours from then");
    expect(suite).toContain("a review opened between them keeps the joiner");
  });
});

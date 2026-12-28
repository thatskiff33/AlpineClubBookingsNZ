import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4250: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the resolved-then-voided refund note's real-database proof stays wired into CI (#4250)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/resolved-voided-refund-note-coverage.realdb.test.ts");
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/resolved-voided-refund-note-coverage.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("covers nothing; its id is still reported, never its key");
    expect(suite).toContain("the re-raise takes its old key and is still queued");
    // #6010, both halves: the gap waits and nothing is raised, then a fresh note only after the officer's answer.
    expect(suite).toContain("nothing raises the $250 again until an officer asks for a new note, and it is then listed and queued under an after-void key");
    expect(suite).toContain("an officer is still asked, and the answered gap is still listed and queued");
  });
});

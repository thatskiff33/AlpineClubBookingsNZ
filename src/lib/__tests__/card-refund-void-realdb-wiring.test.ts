import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #6010: the required PostgreSQL shards run these proofs with the race flag set. */
const read = (path: string) => readFileSync(resolve(__dirname, "../../..", path), "utf8");

describe("the voided card refund note proofs stay wired into CI (#6010)", () => {
  it.each([
    ["card-refund-void-hold", "MUTATION: Retry on a note held in full is refused with the reason and queues nothing, and the list says it waits for an officer"],
    ["card-refund-void-queued-note", "MUTATION: voided between the run's coverage read and its hold read: nothing is made, and the next run makes the $30"],
    ["card-refund-void-answer", "MUTATION: %s ask for a new note at once: one answer is recorded"],
    ["card-refund-void-hand-resolved-reversal", "MUTATION: the reversal made by hand: the officer is asked about the whole refund, and $answer settles all of it"],
    ["card-refund-void-replaced-reversal", "MUTATION: two officers record two different replacements at once: one is taken, one is refused, and one counts"],
  ])("%s runs in a required PostgreSQL shard, and listed in kept-change-realdb", (suite, proof) => {
    expect(realdbFilesToRun()).toContain(`src/lib/__tests__/${suite}.realdb.test.ts`);
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain(`src/lib/__tests__/${suite}.realdb.test.ts`);
    const source = read(`src/lib/__tests__/${suite}.realdb.test.ts`);
    expect(source).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(source).toContain(proof);
  });
});

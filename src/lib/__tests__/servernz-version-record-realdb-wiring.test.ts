import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4366: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the central-server version recorder's real-database proof stays wired into CI (#4366)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/servernz-version-record-race.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/servernz-version-record-race.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const scenario of [
      "records an answer from the connection still stored",
      "records nothing once the same key has been saved again (A -> B -> A)",
      "records nothing once the address has moved, even with the same key",
      "waits for a key change in flight and then records nothing over its forget",
      "lets a separately committed key write and forget clear a recorder holding the row lock",
    ]) {
      expect(suite).toContain(`it("${scenario}"`);
    }
  });
});


it("runs the address/key sync interleavings in a required PostgreSQL shard (#4436)", () => {
  expect(realdbFilesToRun()).toContain("src/lib/__tests__/servernz-connection-race.realdb.test.ts");
});

it("keeps the Other lodges download's in-flight replacement proof in that suite (#4262 review)", () => {
  const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/servernz-connection-race.realdb.test.ts"), "utf8");
  for (const scenario of [
    "hides, unlinks, renames and records NOTHING once the key is replaced while the pull is in flight",
    "applies the same answer when the connection stands (the control)",
  ]) {
    expect(suite).toContain(`it("${scenario}"`);
  }
});

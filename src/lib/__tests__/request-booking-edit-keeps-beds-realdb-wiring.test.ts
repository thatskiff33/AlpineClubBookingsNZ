import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** ALP-1255: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");
const SUITE = "src/lib/__tests__/request-booking-edit-keeps-beds.realdb.test.ts";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

describe("the request booking edit real-database proof stays wired into CI (ALP-1255)", () => {
  it("runs in a required PostgreSQL shard, is listed by the kept-change check, and asks for the beds, the next party and the payment", () => {
    expect(realdbFilesToRun()).toContain(SUITE);
    expect(read("scripts/ci/kept-change-realdb.sh")).toContain(SUITE);
    const suite = read(SUITE);
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a corrected name with the non-member hold off");
    expect(suite).toContain("a corrected name racing the next party's approval");
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #4285: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the COMPLETED-redelivery real-database proof stays wired into CI (#4285)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/completed-redelivery.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/completed-redelivery.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("the recorded settler's redelivery on a COMPLETED booking answers already paid and changes nothing");
    expect(suite).toContain('await import("@/lib/cron-complete-bookings")');
    expect(suite).toContain("processStripeWebhookEvent(event)");
    expect(suite).toContain("completedRedeliveryDeployQuery()");
  });
});

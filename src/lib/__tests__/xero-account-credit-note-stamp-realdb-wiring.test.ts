import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

/** #4685: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the account-credit note stamp's real-database proof stays wired into CI (#4685)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/xero-account-credit-note-stamp.realdb.test.ts");
    const suite = stripComments(readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/xero-account-credit-note-stamp.realdb.test.ts"), "utf8"));
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("MUTATION: two equal credits on one booking each get their own note");
    expect(suite).toContain("MUTATION: a row queued without the credit id, as the deployed release queues it, still stamps by the old match");
    expect(suite).toContain("a replay of the linked note stamps no second credit");
    expect(suite).toContain("MUTATION: a failed create keeps the credit on its executed payload, and the Retry stamps that credit");
    expect(suite).toContain("MUTATION #4705: an inbound note on a booking with two equal cancellation credits stamps one only, the oldest");
    expect(suite).toContain("MUTATION #4705: an inbound note stamps the credit its own outbox row named, not the older equal one");
    expect(suite).toContain("MUTATION #4705: an inbound note a lot of another kind already records stamps no cancellation credit");
    expect(suite).toContain("MUTATION #4705: an inbound note reaching the payment by a link no account-credit outbox row explains stamps nothing");
    expect(suite).toContain("processQueuedXeroOutboxOperations");
    expect(suite).toContain("enqueueXeroAccountCreditNoteOperation");
    expect(suite).toContain('assertSafeRaceDbUrl(RACE_DB_URL, "Account-credit note stamp by id (#4685)")');
    expect(suite.indexOf("assertSafeRaceDbUrl(RACE_DB_URL")).toBeLessThan(suite.indexOf('await import("@/lib/prisma")'));
  });
});

import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** #3953: the required PostgreSQL shards run these proofs with the race flag set. */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the change capture receipt proof stays wired into CI (#3953)", () => {
  it("runs in a required PostgreSQL shard", () => {
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/additional-capture-receipt.realdb.test.ts");
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/additional-capture-receipt.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("the webhook and the confirm route at once, then a replay, queue one receipt");
    expect(suite).toContain("many enqueues at once make one row");
    expect(suite).toContain("queues behind a session holding the change's supplementary-invoice anchor lock");
    expect(suite).toContain("is recorded once, by its receipt, where the figures say the primary's cash did not cover it");
    expect(suite).toContain("is recorded once, by the gap invoice that names it, where the figures cannot say");
    expect(suite).toContain("only one of two receipts claimed at once reaches Xero; the other waits for it");
    expect(suite).toContain("both gates queue on the booking's anchor lock held elsewhere; released, only one passes");
    expect(suite).toContain("an invoice for the change queued after its capture's receipt stored a decision is raised unpaid");
    expect(suite).toContain("a create dead past the staleness threshold blocks neither; a live one blocks both");
    expect(suite).toContain("a retired invoice revived for the capture while its receipt stores a decision is revived unpaid");
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/additional-capture-receipt-sweep-retry.realdb.test.ts");
    const sweepRetry = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/additional-capture-receipt-sweep-retry.realdb.test.ts"),
      "utf8",
    );
    expect(sweepRetry).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(sweepRetry).toContain("a receipt retried after a crash sends its own payment beside the sweep's equal payment on the primary invoice");
    // #4434: a receipt split across invoices, sent and retried leg by leg.
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/additional-capture-receipt-legs.realdb.test.ts");
    const legs = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/additional-capture-receipt-legs.realdb.test.ts"),
      "utf8",
    );
    expect(legs).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(legs).toContain("the second leg refused: the Retry sends only the second leg, and a refund names the first leg's invoice");
    expect(legs).toContain("a later leg never adopts the credit-release sweep's payment of the same reference and amount");
    // Round 7: a capture whose ledger row carries no change stamp.
    expect(realdbFilesToRun()).toContain("src/lib/__tests__/additional-capture-receipt-unattributed.realdb.test.ts");
    const unattributed = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/additional-capture-receipt-unattributed.realdb.test.ts"),
      "utf8",
    );
    expect(unattributed).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(unattributed).toContain("a review charge's capture, read to its change by its reason, makes that change's paid invoice unpaid");
    expect(unattributed).toContain("a capture no change can be read from: the enqueue queues on the booking's lock first");
    expect(unattributed).toContain("a legacy capture's receipt leaves a later change's invoice naming its own capture paid");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #5268: the real-PostgreSQL proof of the developer's repair of a dead card
 * refund self-skips without `RUN_CONCURRENCY_RACE_TESTS`, and hosted CI reaches
 * it only because the race harness imports it. Lose that import and the proof
 * silently becomes a no-op while every suite stays green - so the edge is
 * pinned here, as `superseded-refund-another-door-hold-realdb-wiring.test.ts`
 * pins #4858's. Sekreton's sandbox runs it by name too.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const SUITE = "src/lib/__tests__/card-refund-dead-row-repair.realdb.test.ts";

describe("#5268: the dead card refund repair proof stays wired into CI", () => {
  it("is imported by the race harness CI runs against a real database, and named in the sandbox's real-database check", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./card-refund-dead-row-repair.realdb.test";');
    expect(readFileSync(resolve(REPO_ROOT, "scripts/ci/kept-change-realdb.sh"), "utf8")).toContain(`  ${SUITE}\n`);
    const suite = readFileSync(resolve(REPO_ROOT, SUITE), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    for (const proof of [
      "procedure A lowers the refund to what its charge holds, Paid another way then closes it with matching ledger and Xero amounts, and the member is never paid more than the charge took",
      "procedure A refuses a gap Stripe and the app do not both explain, and writes nothing",
      "procedure A refuses a row it was not written for: another kind of refund, another card payment, more than the charge took, a short payment, or a refund that failed later",
      "procedure A leaves a row alone whose charge is not what stops the close: the payment is short, not the charge",
      "a charge that holds nothing: procedure A lowers the refund to nothing, then procedure B closes it; a second apply of either writes nothing",
      "procedure B refuses while Stripe and the app disagree, the Xero dry run has a finding, or a Stripe refund is matched to the row",
      "a row a Stripe refund is matched to is the button's, not the repair's: A has nothing to lower and B refuses",
      "procedure B refuses a row that reads as nothing owed only because money owed back by hand is counted first",
      "procedure C only reports: it never writes, whatever the row, and takes no --apply",
      "procedure B reads the booking's real Xero dry run where none is handed in, and a finding there keeps the row open",
    ]) {
      expect(suite).toContain(`it("${proof}"`);
    }
  });
});

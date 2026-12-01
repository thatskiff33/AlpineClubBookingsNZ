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
      "procedure B refuses a row with its own amount unsent whose payment reads as holding nothing while a charge still holds money",
      "procedure C only reports: it never writes, whatever the row, and takes no --apply",
      "procedure B reads the booking's real Xero dry run where none is handed in, and a finding there keeps the row open",
      "RACE: Paid another way closes the row while procedure B is reading Stripe: B writes nothing, and the member is paid once",
      "RACE: procedure B closes a row owing nothing while a Paid another way from a stale screen is submitted: no bank payment is recorded, before or after",
      "MUTATION: the row moved off dead under the Payment row while procedure B waited: its claim matches nothing, and nothing is written",
      "MUTATION: the row moved off dead, or its amount moved, under the Payment row while procedure A waited: nothing is lowered",
      "MUTATION: the row's amount moved under the Payment row while procedure A waited, and every check A reads still passes: its claim matches nothing",
      "review finding 2(a): a row Stripe refused once keeps a one-slice plan; a later refund of another amount fills no slice, A lowers the row and its slice, and Paid another way then closes it",
      "review finding 3: a gap refund the app gives to another card refund is refused without --acknowledge-other-refunds, and written and audited with it",
      "review finding 1: with the row's debt in the member-money journal, procedure A then Paid another way leave the nightly money check agreeing at every step",
      "review finding 1: a charge that holds nothing, with the row's debt in the journal: A takes the whole debt with the row, and B then closes it agreeing",
      "review finding 1: where the journal already disagrees with the row, procedure A refuses and writes nothing",
      "review item 4: procedure B on its own takes the row's whole unsent debt out of the journal: a row with 65.00 of its own unsent on a payment holding nothing, closed by B, leaves the nightly money check agreeing",
      "delta review 2: an open hand-back on the booking puts a superseded row whose charge holds enough in the payment-short state: Paid another way and procedure A both send it to C (#5656), and nothing is written",
    ]) {
      expect(suite).toContain(`it("${proof}"`);
    }
  });
});

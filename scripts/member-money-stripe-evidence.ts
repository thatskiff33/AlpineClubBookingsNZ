/**
 * Owner-run Stripe balance evidence back-fill (#5069, Ledger M8 PR 1b):
 * `pnpm run member-money:stripe-evidence --since <YYYY-MM-DD>`.
 *
 * Runs the payments cron's `stripe-balance-evidence` sweep once, from the start of the given club day instead of 7
 * days before the newest stored transaction: how M9 fills history the cron's first run did not reach. Reads Stripe
 * only, stores each balance transaction and payout once (a repeat run inserts nothing new), and changes nothing in
 * Stripe. Prints the sweep's result as JSON. Exits 1 when Stripe refuses the key a read (the result carries Stripe's
 * message, which names the resource), or on an error; 2 when Stripe sent a transaction or payout the evidence tables refused; 0 otherwise.
 */
import { requireCalendarDate, startOfClubDay } from "../src/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "../src/lib/club-time-zone-runtime";
import { prisma } from "../src/lib/prisma";
import { syncStripeBalanceEvidence } from "../src/lib/stripe-balance-evidence-sync";

const USAGE = "member-money:stripe-evidence --since <YYYY-MM-DD>";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) { console.log(USAGE); return; }
  if (args.length !== 2 || args[0] !== "--since") throw new Error(`--since is required, and nothing else. ${USAGE}`);
  const day = requireCalendarDate(args[1]!);
  const since = startOfClubDay(day, await readClubTimeZoneOutsideRequest());
  // No read budget: the back-fill is the remedy the cron's budget warning names, so it reads until Stripe is done.
  const result = await syncStripeBalanceEvidence({ since, readBudgetMs: Number.POSITIVE_INFINITY });
  console.log(JSON.stringify(result, null, 2));
  if (result.outcome === "skipped") throw new Error("Stripe is not configured: nothing was read.");
  if (result.outcome === "permission-denied" || result.outcome === "read-budget-exceeded") process.exitCode = 1;
  else if (result.refused.length > 0) process.exitCode = 2;
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

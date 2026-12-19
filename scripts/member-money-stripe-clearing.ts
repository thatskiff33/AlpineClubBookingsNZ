/**
 * Owner-run Stripe clearing report (#5069, Ledger M8 PR 1b):
 * `pnpm run member-money:stripe-clearing --from <YYYY-MM-DD> --to <YYYY-MM-DD>`.
 *
 * Read-only and repairs nothing. The dates are club days, both included. Each payout's composition is read from
 * Stripe first; everything else in one READ ONLY RepeatableRead snapshot (`stripe-clearing-report.ts`). Prints the
 * report as JSON with a `verdict`. Exits 2 on `DIFFERENCE` (journal clearing matched by Stripe id, plus the listed
 * items, is not Stripe's own movement); 3 on `INCOMPLETE` (it balances, but the stored evidence does not reach the
 * range's end, a sweep refused a transaction, or the journal holds clearing no transaction names; `warnings` says
 * which); 1 on an error; 0 only on `BALANCED`. Its `xero` block says what the Stripe fee and payout poster did with
 * each item (#4997) and lists the fees re-dated past a Xero lock and the payouts held for one; it never changes the
 * exit code. `docs/MAINTENANCE.md` has the card.
 */
import { endOfClubDayExclusive, requireCalendarDate, startOfClubDay } from "../src/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "../src/lib/club-time-zone-runtime";
import { prisma } from "../src/lib/prisma";
import { readStripeClearingReport } from "../src/lib/stripe-clearing-report";

const USAGE = "member-money:stripe-clearing --from <YYYY-MM-DD> --to <YYYY-MM-DD>";

function option(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value || value.startsWith("--")) throw new Error(`${name} is required. ${USAGE}`);
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) { console.log(USAGE); return; }
  const known = new Set(["--from", "--to"]);
  if (args.some((arg, index) => arg.startsWith("--") ? !known.has(arg) : !known.has(args[index - 1] ?? ""))) throw new Error(`Unknown argument. ${USAGE}`);
  const first = requireCalendarDate(option(args, "--from"));
  const last = requireCalendarDate(option(args, "--to"));
  if (last < first) throw new Error(`--to is before --from. ${USAGE}`);
  // Club days to instants through the club-time kernel (INV-DATE); the zone is read once, outside the snapshot.
  const zone = await readClubTimeZoneOutsideRequest();
  const report = await readStripeClearingReport({ from: startOfClubDay(first, zone), to: endOfClubDayExclusive(last, zone) });
  console.log(JSON.stringify({ range: { from: first, to: last, zone }, ...report }, null, 2));
  if (report.verdict === "DIFFERENCE") process.exitCode = 2;
  else if (report.verdict === "INCOMPLETE") process.exitCode = 3;
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

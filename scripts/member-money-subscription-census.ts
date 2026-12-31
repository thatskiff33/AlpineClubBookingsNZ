/**
 * `pnpm run member-money:subscription-census --since <instant>` — the owner-run
 * subscription census (#4519, Ledger M7; docs/MAINTENANCE.md). READ-ONLY: one
 * repeatable-read, READ ONLY snapshot of the database DATABASE_URL names. It
 * writes nothing, repairs nothing and calls no provider.
 *
 * `--since` is when M7 was deployed, as an ISO instant with its offset. A charge
 * created before it was never posted to the journal and is not a fault.
 *
 * A club whose money journal is paused for its currency is told so, with no findings.
 *
 * Exit status: 0 no fault, 1 the command failed, 2 at least one fault.
 */
import { z } from "zod";
import { getClubFormat } from "../src/lib/club-format-settings";
import { bookingJournalInactiveReason, readSubscriptionCensus } from "../src/lib/member-money";
import { withReadOnlySnapshot } from "../src/lib/read-only-snapshot";
import { prisma } from "../src/lib/prisma";

const USAGE = "Usage: pnpm run member-money:subscription-census --since <when M7 was deployed, such as 2027-01-20T21:00:00+13:00>";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) { console.log(USAGE); return; }
  const since = args.length === 2 && args[0] === "--since" ? z.iso.datetime({ offset: true }).safeParse(args[1]) : null;
  if (!since?.success) throw new Error(USAGE);
  // A club whose currency has no card pathway posts nothing, so every charge would read as missed.
  const inactive = bookingJournalInactiveReason(await getClubFormat());
  if (inactive) { console.log(JSON.stringify({ since: since.data, journalInactive: inactive }, null, 2)); return; }
  const census = await withReadOnlySnapshot(prisma, (tx) => readSubscriptionCensus(tx, { since: new Date(since.data) }), { timeout: 60_000 });
  console.log(JSON.stringify({ since: since.data, ...census }, null, 2));
  if (census.faults.length > 0) process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Subscription census failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());

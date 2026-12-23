/**
 * #3879 PR 1: READ-ONLY measurement of what routing the account-credit
 * disposition rule through the one restore rule would change, per reader.
 * The owner runs it on a RESTORED BACKUP, never on production, and posts only
 * the aggregate figures on #3879:
 *
 *   pnpm run payments:audit-restore-disposition           # counts and cents
 *   pnpm run payments:audit-restore-disposition --list    # also booking, payment and task ids
 *   pnpm run payments:audit-restore-disposition --json    # machine-readable, aggregates only
 *   pnpm run payments:audit-restore-disposition --json --list  # machine-readable, with ids
 *
 * Every read runs in one read-only snapshot the server refuses to write in; it
 * takes no lock, writes nothing and calls no provider. It prints no member
 * names or emails. Runbook: docs/MAINTENANCE.md.
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { readClubTimeZoneOutsideRequest } from "../src/lib/club-time-zone-runtime";
import { formatRestoreDispositionMeasure, measureRestoreDisposition, restoreDispositionAggregates } from "../src/lib/restore-disposition-measure";

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: pnpm run payments:audit-restore-disposition [--list] [--json]");
    return;
  }
  const measure = await measureRestoreDisposition(prisma, await readClubTimeZoneOutsideRequest());
  const list = argv.includes("--list");
  console.log(
    argv.includes("--json")
      ? JSON.stringify(list ? measure : restoreDispositionAggregates(measure), null, 2)
      : formatRestoreDispositionMeasure(measure, { list }),
  );
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

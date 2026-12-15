/**
 * Read-only audit of guests whose stored stay range (`BookingGuest.stayStart`
 * / `stayEnd`) disagrees with their nights (`INV-DATE-012`). Before #5821 a
 * booking edit could store a range that left a night outside it; this lists
 * any such guest with its booking reference, the stored range and the range
 * its nights imply.
 *
 * REPORT ONLY - this script never writes and never repairs. It has no
 * `--apply`. If it lists rows, a repair is a separate owner decision. The rule
 * and its limits live in `src/lib/guest-stay-range-drift-audit.ts`; the
 * runbook is in `docs/MAINTENANCE.md`.
 *
 * Running it on production is an owner step. Agents use a local or test
 * database only.
 *
 *   pnpm run --silent bookings:audit-stay-range-drift --summary
 *   pnpm run --silent bookings:audit-stay-range-drift > ~/stay-range-drift.txt
 */
import "dotenv/config";
import process from "node:process";

import { auditGuestStayRangeDrift } from "../src/lib/guest-stay-range-drift-audit";
import {
  formatGuestStayRangeDriftReport,
  parseGuestStayRangeDriftAuditArgs,
} from "../src/lib/guest-stay-range-drift-audit-report";
import { prisma } from "../src/lib/prisma";

function printUsage() {
  console.log(`Usage:
  pnpm run --silent bookings:audit-stay-range-drift              # full report, with booking references
  pnpm run --silent bookings:audit-stay-range-drift --summary    # counts only
  pnpm run --silent bookings:audit-stay-range-drift --json       # the result as JSON alone

This audit is read-only. It never writes and never calls Xero/Stripe/SES.
It writes no file: redirect its output to keep one, to a path outside this
checkout (such as ~/), and keep that file off the public repository and issues.
It reads in one snapshot held for up to 120 seconds; do not run it while a
migration runs.

Options:
  --summary   Print the counts alone.
  --json      Print the result as JSON alone, so the output parses.
  --help, -h  Show this help.
`);
}

async function main() {
  const args = parseGuestStayRangeDriftAuditArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  const result = await auditGuestStayRangeDrift();
  // JSON alone, so a redirected `--json` file parses.
  console.log(
    args.json
      ? JSON.stringify(result, null, 2)
      : formatGuestStayRangeDriftReport(result, { summaryOnly: args.summary }),
  );
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : "Unknown stay-range drift audit error");
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });

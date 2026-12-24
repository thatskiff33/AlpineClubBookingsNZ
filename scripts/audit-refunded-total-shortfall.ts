/**
 * Read-only audit of payments whose stored refunded total is below their card
 * refunds plus account-credit settlements plus the bank cash of "Paid another
 * way" closes, plus the invoice corrections counted on a paid bank transfer
 * (#3640, #4280, ALP-1068, `INV-PAY-103`, `INV-PAY-126`). It reports
 * apart the part the old max-based arithmetic can account for (a card refund
 * that met a credit), a shortfall with another cause, and a cancelled booking's
 * stored total the next recount would lower.
 *
 * REPORT ONLY - this script never writes, never repairs and never calls a live
 * provider. The repair question goes to the owner with this report as the
 * evidence. The arithmetic and its caveats live in
 * `src/lib/refunded-total-shortfall-audit.ts`.
 *
 * Never while a migration runs: the audit holds one read-only RepeatableRead
 * snapshot for up to 120 s (#4280), and may reach that bound on a very large
 * database.
 *
 * SAFE USAGE - run against a NON-PRODUCTION copy:
 *
 *   DATABASE_URL='postgresql://user:pass@127.0.0.1:5432/scratch_copy' \
 *     pnpm run payments:audit-refunded-total
 */
import "dotenv/config";
import process from "node:process";

import {
  auditRefundedTotalShortfalls,
  formatRefundedTotalShortfallReport,
} from "../src/lib/refunded-total-shortfall-audit";
import { prisma } from "../src/lib/prisma";
import { getClubFormat } from "../src/lib/club-format-settings";

function printUsage() {
  console.log(`Usage:
  pnpm run payments:audit-refunded-total         # read-only audit (default)
  pnpm run payments:audit-refunded-total --json  # also emit machine-readable JSON

This audit is read-only. It never writes and never calls Xero/Stripe/SES.
Do not run it while a migration runs: it reads in one snapshot held for up to
120 seconds, and on a very large database it may reach that bound.

Options:
  --json          Emit machine-readable JSON alongside the human report.
  --help, -h      Show this help.
`);
}

async function main() {
  // A POSIX shell forwards a literal `--` if somebody writes one; skip it, as
  // `scripts/agent-context.ts` and `scripts/stale-containers.mjs` do.
  const argv = process.argv.slice(2).filter((arg) => arg !== "--");
  if (argv.includes("--help") || argv.includes("-h")) {
    printUsage();
    return;
  }
  for (const arg of argv) {
    if (arg !== "--json") throw new Error(`Unknown argument: ${arg}`);
  }

  // The club's format (#3565), read once before the audit query.
  const format = await getClubFormat();
  const result = await auditRefundedTotalShortfalls();
  console.log(formatRefundedTotalShortfallReport(result, format));

  if (argv.includes("--json")) {
    console.log("");
    console.log(JSON.stringify(result, null, 2));
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : "Unknown refunded-total audit error");
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });

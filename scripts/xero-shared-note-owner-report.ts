/**
 * #5466: LIST the payments whose stored refunded total the shared-note rule
 * would change - an edit's credit note two payments reach now counts once, on
 * the payment of the booking it was raised for.
 *
 *   pnpm exec tsx --conditions=react-server scripts/xero-shared-note-owner-report.ts          # each payment, its stored and new total, and the notes
 *   pnpm exec tsx --conditions=react-server scripts/xero-shared-note-owner-report.ts --json   # machine-readable (logs go to stderr)
 *
 * Read-only: it writes nothing, takes no lock and makes no Xero call. Each
 * total listed moves on its own at the payment's next credit-note recount.
 * Runbook: docs/MAINTENANCE.md, "List the refunded totals the shared-note
 * rule changes (#5466)". The logic lives in `src/lib/xero-shared-note-owner-report.ts`.
 */
import "dotenv/config";
import process from "node:process";
import logger from "../src/lib/logger";
import { prisma } from "../src/lib/prisma";
import { sendLogsToStderr } from "../src/lib/xero-revived-refund-note-cli";
import { runSharedNoteOwnerReportCli } from "../src/lib/xero-shared-note-owner-report";

// Before any work: stdout carries the report only.
sendLogsToStderr(logger);

runSharedNoteOwnerReportCli(process.argv.slice(2), {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
})
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

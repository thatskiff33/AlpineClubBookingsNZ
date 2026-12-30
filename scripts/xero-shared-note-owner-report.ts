/**
 * #5466: LIST the payments whose refunded total the shared-note rule changes -
 * a note two payments reach counts once: an edit's note on the payment of the
 * booking it was raised for, however it was paid, and only what that booking
 * has already given back on the payment whose invoice the note paid. It also
 * lists the notes whose money may have gone back twice, to check by hand.
 *
 *   pnpm run xero:shared-note-owner-report         # each payment: its figure under the two earlier rules and the new one, the stored one, and the notes
 *   pnpm run xero:shared-note-owner-report --json # machine-readable (logs go to stderr)
 *
 * Read-only: it writes nothing, takes no lock, sends no alert and makes no
 * Xero call. It decides every figure from the links as they are now, so it can
 * be run any time after the deploy. Runbook: docs/MAINTENANCE.md, "List the
 * refunded totals the shared-note rule changes (#5466)". The logic lives in
 * `src/lib/xero-shared-note-owner-report.ts`.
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

/**
 * `pnpm run member-money:read-old-invoices --out <file>` — reads from Xero the
 * invoices of old subscription bills and joining fees, for the member-money trial
 * run (#4521, Ledger M9 part 4; the owner's guide is `docs/MAINTENANCE.md`). What it
 * is told, checks and says is `src/lib/old-membership-invoice-command.ts`.
 *
 * FOR THE LIVE SITE ONLY, NEVER A COPY: a copy holds the live site's Xero login,
 * and renewing it there stops the live site's working. It is refused anywhere
 * else, and with any database but the site's own. It only reads: nothing changes
 * in Xero, and nothing in this app's database bar the count of Xero calls. The
 * file holds members' invoices, so it is written for its owner alone (mode 0600),
 * outside the repository; keep it private and delete it after the trial.
 *
 * Exit status 0 when every invoice has an answer; 2 when it stopped early or an
 * invoice could not be read (run it again: it carries on from the file); 1 when
 * the run itself failed.
 */
import "dotenv/config";
import { resolve } from "node:path";
import process from "node:process";

import { readOldInvoicesCommand } from "../src/lib/old-membership-invoice-command";
import { prisma } from "../src/lib/prisma";
import { getAuthenticatedXeroClient } from "../src/lib/xero-api-client";

readOldInvoicesCommand({
  argv: process.argv.slice(2), databaseUrl: process.env.DATABASE_URL ?? "", folder: process.cwd(), repository: resolve(import.meta.dirname, ".."),
  client: prisma, openSession: getAuthenticatedXeroClient, print: (line) => process.stdout.write(`${line}\n`),
})
  .then((status) => {
    process.exitCode = status;
  })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

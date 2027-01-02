/**
 * `pnpm run member-money:back-post` — a trial run of the member-money journal's
 * back-post over every old booking and paid group (#4521, Ledger M9 part 2; the owner's guide is
 * `docs/MAINTENANCE.md`). What it is told, checks and prints is
 * `src/lib/member-money-back-post-command.ts`.
 *
 * FOR A RESTORED COPY ONLY, NEVER THE LIVE SITE: it takes the club-wide booking
 * lock about once a booking, so it is refused unless the installation is declared
 * a copy. It has no way to save. Each booking, and each paid
 * group with every joiner its organiser paid for, is posted, checked and rolled
 * back in a transaction of its own, and nothing is sent to Stripe, Xero or
 * anyone's email.
 *
 * Exit status 2 when a booking, a group or a member's credit is left out, money on a
 * booking that is no sale does not balance, or a sign-off matches nothing any more.
 *
 * Part 4 (`member-money-back-post-subscriptions.ts`): after the bookings, every
 * old subscription bill and joining fee, a family's season in one transaction.
 * Exit status 2 too when one of those is left out or waits for a later part.
 */
import "dotenv/config";
import process from "node:process";

import logger from "../src/lib/logger";
import { memberMoneyBackPostCommand } from "../src/lib/member-money-back-post-command";
import { prisma } from "../src/lib/prisma";

// The live doors log each credit row they leave for this run, on the same output as the report, which names every one itself.
logger.level = "warn";

memberMoneyBackPostCommand({ argv: process.argv.slice(2), databaseUrl: process.env.DATABASE_URL ?? "", folder: process.cwd(), client: prisma, print: (text) => process.stdout.write(`${text}\n`) })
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

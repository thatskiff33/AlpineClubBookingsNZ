/**
 * `pnpm run member-money:back-post` — a trial run of the member-money journal's
 * back-post over every old booking and paid group (#4521, Ledger M9 part 2; the owner's guide is
 * `docs/MAINTENANCE.md`).
 *
 * FOR A RESTORED COPY ONLY, NEVER THE LIVE SITE: it takes the club-wide booking
 * lock about once a booking. It has no way to save. Each booking, and each paid
 * group with every joiner its organiser paid for, is posted, checked and rolled
 * back in a transaction of its own, and nothing is sent to Stripe, Xero or
 * anyone's email.
 *
 * Exit status 2 when a booking, a group or a member's credit is left out, money on a booking that
 * is no sale does not balance, or a sign-off matches nothing any more.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import process from "node:process";

import { describeBackPostTarget } from "../src/lib/booking-ledger-back-post-report";
import { parseBookingLedgerAcknowledgements } from "../src/lib/booking-ledger-projection-census-report";
import { getClubFormat } from "../src/lib/club-format-settings";
import logger from "../src/lib/logger";
import { runMemberMoneyTrial } from "../src/lib/member-money-back-post";
import { formatTrialLocks, formatTrialOutcome, formatTrialSummary, trialNeedsAttention } from "../src/lib/member-money-back-post-report";
import { prisma } from "../src/lib/prisma";
import { formatCents } from "../src/lib/utils";

const USAGE = `Usage:
  pnpm run member-money:back-post [--booking <id> ...] [--member <id> ...] [--limit <n>] [--acknowledged <file.json>] [--json]

  A trial run: each old booking's money is posted into the member-money journal,
  checked, and rolled back. NOTHING IS SAVED, and there is no option that saves.
  A group its organiser paid for is one item: the payment and every joiner it
  paid for, all ready or all left out. A booking account credit was spent on is
  tried with that member's whole credit and every other booking it touched.

  RUN IT ON A RESTORED COPY, NEVER THE LIVE SITE. It takes the club-wide booking
  lock about once a booking, so on the live site members' payments would wait.

  --booking <id>  This booking only; repeat for several. A joiner the organiser
                  paid for runs the whole group, and one with account credit on
                  it runs that member's credit and every booking it touched.
  --member <id>   This member's account credit, with every booking it touched;
                  repeat for several.
  --limit <n>     The first n bookings, in id order, a whole group, or a
                  member's credit with its bookings, counting as one. Not with
                  --booking or --member.
  --acknowledged <file>
                  The owner's acknowledgement file, the one booking-ledger:census
                  reads. It waives only the old ledger's own differences, to the
                  cent, never a journal one.
  --json          Print the whole result as JSON after the report. Its "locks"
                  part is how long each transaction held the lock, and is the only
                  part that differs between two runs.
  --help, -h      Show this help.

  Exit status: 0 nothing needs a person; 2 a booking, a group or a member's
  credit is left out,
  a booking that is no sale received and gave back different amounts, or a
  sign-off in the --acknowledged file matches nothing any more; 1 the run itself
  failed.`;

type Options = { json: boolean; bookingIds: string[]; memberIds: string[]; limit: number | null; acknowledged: string | null };

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { json: false, bookingIds: [], memberIds: [], limit: null, acknowledged: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (arg === "--json") options.json = true;
    else if (arg === "--booking" && argv[index + 1]) options.bookingIds.push(argv[(index += 1)]!);
    else if (arg === "--member" && argv[index + 1]) options.memberIds.push(argv[(index += 1)]!);
    else if (arg === "--acknowledged" && argv[index + 1]) options.acknowledged = argv[(index += 1)]!;
    else if (arg === "--limit" && argv[index + 1]) {
      const limit = Number(argv[(index += 1)]);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit needs a positive integer");
      options.limit = limit;
    } else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  if (options.bookingIds.length + options.memberIds.length > 0 && options.limit !== null) throw new Error(`--booking or --member cannot be used with --limit\n\n${USAGE}`);
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  // The live doors log each credit row they leave for this run, on the same output as the report, which names every one itself.
  logger.level = "warn";
  process.stdout.write(`${describeBackPostTarget(process.env.DATABASE_URL ?? "", { apply: false, confirmDatabase: null })}\n`);
  process.stdout.write("For a restored copy only: this takes the club-wide booking lock about once a booking. Nothing is saved.\n\n");
  const format = await getClubFormat();
  const money = (cents: number) => formatCents(cents, format);
  const trial = await runMemberMoneyTrial({
    client: prisma,
    bookingIds: options.bookingIds,
    memberIds: options.memberIds,
    limit: options.limit,
    acknowledgements: options.acknowledged ? parseBookingLedgerAcknowledgements(readFileSync(options.acknowledged, "utf8")) : [],
    onOutcome: (outcome) => {
      for (const line of formatTrialOutcome(outcome, money)) process.stdout.write(`${line}\n`);
    },
  });
  process.stdout.write(`\n${formatTrialSummary(trial, money)}\n${formatTrialLocks(trial.locks)}\n`);
  if (options.json) process.stdout.write(`${JSON.stringify(trial, null, 2)}\n`);
  if (trialNeedsAttention(trial)) process.exitCode = 2;
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

import "server-only";

/**
 * `pnpm run member-money:back-post`, all but its process: what it is told, where it
 * may run, which parts it tries and what it prints (#4521, Ledger M9; the owner's
 * guide is `docs/MAINTENANCE.md`). It saves nothing.
 *
 * TWO PARTS. Old bookings, paid groups and the account credit tied to them
 * (`member-money-back-post.ts`), then old subscription bills and joining fees
 * (`member-money-back-post-subscriptions.ts`). A member named is tried in both, and
 * one with nothing in a part has nothing to do there. Each part totals its own
 * money and no dollar is in both: what an age-group change gave back is the bill's
 * where its invoice took it, and account credit for the rest.
 *
 * WHERE. Only where the installation is declared a copy (`refuseUnlessCopy`), asked
 * before anything is read: it holds the club-wide booking lock.
 */
import { readFileSync } from "node:fs";
import type { PrismaClient } from "@prisma/client";

import { describeBackPostTarget } from "@/lib/booking-ledger-back-post-report";
import { parseBookingLedgerAcknowledgements } from "@/lib/booking-ledger-projection-census-report";
import { getClubFormat } from "@/lib/club-format-settings";
import { readMembersWithCredit, runMemberMoneyTrial } from "@/lib/member-money-back-post";
import { formatTrialLocks, formatTrialOutcome, formatTrialSummary, trialNeedsAttention } from "@/lib/member-money-back-post-report";
import { refuseAnotherOrganisationsFile, runMembershipTrial } from "@/lib/member-money-back-post-subscriptions";
import { formatMembershipOutcome, formatMembershipSummary, membershipNeedsAttention } from "@/lib/member-money-back-post-subscriptions-report";
import { parseOldInvoiceFile } from "@/lib/old-membership-invoice-read";
import { readSiteSettings, refuseUnlessCopy } from "@/lib/site-settings-database";
import { formatCents } from "@/lib/utils";

const USAGE = `Usage:
  pnpm run member-money:back-post [--booking <id> ...] [--member <id> ...] [--limit <n>] [--acknowledged <file.json>] [--json]
                                  [--read-xero <file.json>] [--season <year>]
                                  [--copy-database <host>:<port>/<database>]

  A trial run: each old booking's money is posted into the member-money journal,
  checked, and rolled back. NOTHING IS SAVED, and there is no option that saves.
  A group its organiser paid for is one item: the payment and every joiner it
  paid for, all ready or all left out. A booking account credit was spent on is
  tried with that member's whole credit and every other booking it touched.

  RUN IT ON A RESTORED COPY, NEVER THE LIVE SITE. It takes the club-wide booking
  lock about once a booking, so on the live site members' payments would wait. It
  is refused unless the installation is declared a copy
  (APP_ENVIRONMENT_ROLE=non-production), and asks for the database by name when
  no settings file names one.

  --booking <id>  This booking only; repeat for several. A joiner the organiser
                  paid for runs the whole group, and one with account credit on
                  it runs that member's credit and every booking it touched.
  --member <id>   This member's account credit, with every booking it touched,
                  then their old subscription bills and joining fee; repeat for
                  several.
  --limit <n>     The first n bookings, in id order, a whole group, or a
                  member's credit with its bookings, counting as one. Not with
                  --booking or --member.
  --acknowledged <file>
                  The owner's acknowledgement file, the one booking-ledger:census
                  reads. It waives only the old ledger's own differences, to the
                  cent, never a journal one.
  --read-xero <file>
                  The invoices pnpm run member-money:read-old-invoices read on
                  the LIVE site. This command asks Xero nothing. Without the
                  file, an old subscription bill or joining fee with a Xero
                  invoice is left out as "paid in Xero, amount not held".
  --season <year> Old subscription bills of this season only, and no joining
                  fees. Bookings and account credit are not tried. With
                  --member, that member's bills of that season.
                  --booking alone and --limit try no bills or fees, so they
                  cannot be used with --read-xero, nor with --season.
                  --acknowledged is for bookings, so not with --season.
  --copy-database <host>:<port>/<database>
                  The copy's own database, which DATABASE_URL has to be. Needed
                  where no .env here names one, as in a container.
  --json          Print the whole result as JSON after the report. Its "locks"
                  part is how long each transaction held the lock, and is the only
                  part that differs between two runs.
  --help, -h      Show this help.

  Exit status: 0 nothing needs a person; 2 a booking, a group, a member's credit,
  or an old subscription bill or joining fee is left out or waits for a later
  part, a bill or fee has a note to look in Xero, a booking that is no sale received and gave back different amounts, or a
  sign-off in the --acknowledged file matches nothing any more; 1 the run itself
  failed.`;

type Options = { json: boolean; bookingIds: string[]; memberIds: string[]; limit: number | null; acknowledged: string | null; readXero: string | null; season: number | null; copyDatabase: string | null };

/** Bookings, and the account credit tied to them: every run but one of a season's bills. */
const triesBookings = (options: Options) => options.season === null;
/** Old subscription bills and joining fees: every run but one of named bookings alone, or of the first so many. */
const triesMembership = (options: Options) => options.limit === null && (options.bookingIds.length === 0 || options.memberIds.length > 0);

function parseArgs(argv: readonly string[]): Options | "help" {
  const options: Options = { json: false, bookingIds: [], memberIds: [], limit: null, acknowledged: null, readXero: null, season: null, copyDatabase: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--json") options.json = true;
    else if (arg === "--booking" && argv[index + 1]) options.bookingIds.push(argv[(index += 1)]!);
    else if (arg === "--member" && argv[index + 1]) options.memberIds.push(argv[(index += 1)]!);
    else if (arg === "--acknowledged" && argv[index + 1]) options.acknowledged = argv[(index += 1)]!;
    else if (arg === "--read-xero" && argv[index + 1]) options.readXero = argv[(index += 1)]!;
    else if (arg === "--copy-database" && argv[index + 1]) options.copyDatabase = argv[(index += 1)]!;
    else if (arg === "--season" && argv[index + 1]) {
      const season = Number(argv[(index += 1)]);
      if (!Number.isInteger(season) || season < 1900) throw new Error("--season needs a year, such as 2025");
      options.season = season;
    } else if (arg === "--limit" && argv[index + 1]) {
      const limit = Number(argv[(index += 1)]);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit needs a positive integer");
      options.limit = limit;
    } else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  const named = options.bookingIds.length + options.memberIds.length > 0;
  if (named && options.limit !== null) throw new Error(`--booking or --member cannot be used with --limit\n\n${USAGE}`);
  if (options.season !== null && (options.bookingIds.length > 0 || options.limit !== null)) throw new Error(`--season cannot be used with --booking or --limit\n\n${USAGE}`);
  // An option the chosen part would not read is refused, so nobody believes it was used.
  if (options.readXero && !triesMembership(options)) throw new Error(`--read-xero is for subscription bills and joining fees, which --booking and --limit leave out\n\n${USAGE}`);
  if (options.acknowledged && options.season !== null) throw new Error(`--acknowledged is for bookings, which --season leaves out\n\n${USAGE}`);
  return options;
}

/** The members named who have account credit. A name this database does not know is refused before anything runs. */
async function membersWithCredit(client: PrismaClient, memberIds: readonly string[]): Promise<string[]> {
  if (memberIds.length === 0) return [];
  const known = (await client.member.findMany({ where: { id: { in: [...memberIds] } }, select: { id: true } })).map((member) => member.id);
  const unknown = memberIds.filter((id) => !known.includes(id));
  if (unknown.length > 0) throw new Error(`No member ${unknown.join(", ")} in this database.`);
  return readMembersWithCredit(client, memberIds);
}

/** The whole command. Returns its exit status; a failure is thrown. */
export async function trialRunCommand(args: {
  argv: readonly string[];
  databaseUrl: string;
  /** Where the command was started: `.env` is read from here. */
  folder: string;
  client: PrismaClient;
  print: (text: string) => void;
}): Promise<0 | 2> {
  const { client, print } = args;
  const options = parseArgs(args.argv);
  if (options === "help") {
    print(USAGE);
    return 0;
  }
  print(describeBackPostTarget(args.databaseUrl, { apply: false, confirmDatabase: null }));
  await refuseUnlessCopy({ databaseUrl: args.databaseUrl, settings: readSiteSettings(args.folder), copyDatabase: options.copyDatabase });
  print("For a restored copy only: this takes the club-wide booking lock about once a booking. Nothing is saved.\n");
  const format = await getClubFormat();
  const money = (cents: number) => formatCents(cents, format);
  // Read and checked before anything runs: a file that is not one stops the run here.
  const invoices = options.readXero ? parseOldInvoiceFile(readFileSync(options.readXero, "utf8")) : null;
  const acknowledgements = options.acknowledged ? parseBookingLedgerAcknowledgements(readFileSync(options.acknowledged, "utf8")) : [];
  await refuseAnotherOrganisationsFile(client, invoices);
  const withCredit = await membersWithCredit(client, options.memberIds);
  // Members named, none with credit and no booking named: there is nothing of this part to try, and an empty list would try every booking.
  const nothingNamed = options.memberIds.length > 0 && withCredit.length + options.bookingIds.length === 0;
  const trial = !triesBookings(options) || nothingNamed ? null : await runMemberMoneyTrial({
    client, bookingIds: options.bookingIds, memberIds: withCredit, limit: options.limit, acknowledgements,
    onOutcome: (outcome) => formatTrialOutcome(outcome, money).forEach(print),
  });
  if (triesBookings(options)) for (const id of options.memberIds) if (!withCredit.includes(id)) print(`Member ${id} has no account credit, so there is none to try.`);
  if (trial) print(`\n${formatTrialSummary(trial, money)}\n${formatTrialLocks(trial.locks)}`);
  const membership = !triesMembership(options) ? null : await runMembershipTrial({
    client, invoices, seasonYear: options.season, memberIds: options.memberIds,
    onOutcome: (outcome) => formatMembershipOutcome(outcome, money).forEach(print),
  });
  if (membership) print(`\n${formatMembershipSummary(membership, money)}\n${formatTrialLocks(membership.locks)}`);
  if (membership && options.memberIds.length > 0) print("Only a whole run, without --member, shows an old joining fee or bill left under a record that is gone, such as one merged into a member named here.");
  if (options.json) print(JSON.stringify({ ...trial, membership }, null, 2));
  return (trial && trialNeedsAttention(trial)) || (membership && membershipNeedsAttention(membership)) ? 2 : 0;
}

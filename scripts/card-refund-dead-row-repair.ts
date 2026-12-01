import "dotenv/config";

import { givenUpCardRefundsOfBooking, repairDeadCardRefund, type DeadCardRefundRepairReport } from "../src/lib/card-refund-dead-row-repair";
import {
  DEAD_CARD_REFUND_REPAIR_COMMAND,
  DEAD_CARD_REFUND_REPAIR_SECTION,
  type DeadCardRefundRepairProcedure,
} from "../src/lib/card-refund-repair-copy";
import { prisma } from "../src/lib/prisma";
import { formatCentsPlain } from "../src/lib/utils";
import { isMainModule } from "./lib/is-main-module.mjs";

/**
 * #5268: the developer's repair of a card refund Stuck States cannot settle.
 * The procedures, and when each applies, are in `docs/MAINTENANCE.md`
 * ("Repair a card refund Stuck States cannot settle"); the rules are
 * `src/lib/card-refund-dead-row-repair.ts`. It never moves money and never
 * writes to Xero. A dry run unless `--apply` is given.
 */

const PROCEDURES: readonly DeadCardRefundRepairProcedure[] = ["A", "B", "C"];

function printUsage() {
  console.log(`Usage:
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --booking <booking id>
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id>
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure A
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure A --apply --actor <member id> --note "<why>"
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure B
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure B --apply --actor <member id> --note "<why>"

Follow "${DEAD_CARD_REFUND_REPAIR_SECTION}" in docs/MAINTENANCE.md.

  --booking <id>     List the booking's given-up card refunds with their ids,
                     and do nothing else. The booking's id is the end of its
                     page's address.
  --operation <id>   The card refund's id, from that list.
  --procedure <A|B|C>
                     A lowers a superseded payment's refund to what its charge
                     still holds. B closes a refund that owes nothing and has
                     no Stripe refund matched to it. C only reports, and is the
                     default.
  --apply            Write. Without it nothing is written (a dry run).
  --actor <id>       Required with --apply: the member recorded as having
                     applied it. Kept on the audit row as who did it.
  --note "<why>"     Required with --apply; kept on the audit row.
  --acknowledge-other-refunds <cents>
                     Procedure A only. Needed where part of the gap went back
                     as refunds the app gives to other card refund rows: you
                     have checked the booking and will refund the member that
                     much from it in the ordinary way. Give that share in
                     cents, exactly as the dry run prints it; any other figure
                     is refused.

It reads Stripe, and for B the booking's Xero dry run. It never sends money,
never asks Stripe for a refund and never writes to Xero.`);
}

interface Args {
  bookingId: string | null;
  operationId: string | null;
  procedure: DeadCardRefundRepairProcedure;
  apply: boolean;
  actorMemberId: string | null;
  note: string | null;
  acknowledgeOtherRefundsCents: number | null;
  help: boolean;
}

/** A flag's value: the next argument, never another flag (`--note --apply` must not store "--apply" as the note). */
function valueOf(argv: readonly string[], index: number, flag: string, what: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.trim() === "" || value.startsWith("--")) throw new Error(`${flag} needs ${what}.`);
  return value;
}

export function parseCardRefundRepairArgs(argv: readonly string[]): Args {
  const args: Args = { bookingId: null, operationId: null, procedure: "C", apply: false, actorMemberId: null, note: null, acknowledgeOtherRefundsCents: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--apply") {
      args.apply = true;
    } else if (arg === "--dry-run") {
      args.apply = false;
    } else if (arg === "--acknowledge-other-refunds") {
      const cents = valueOf(argv, index, arg, "the share of the gap in cents, as the dry run prints it");
      if (!/^\d+$/.test(cents) || !Number.isSafeInteger(Number(cents))) throw new Error("--acknowledge-other-refunds takes a whole number of cents, such as 2000.");
      args.acknowledgeOtherRefundsCents = Number(cents);
      index += 1;
    } else if (arg === "--booking") {
      args.bookingId = valueOf(argv, index, arg, "a booking id");
      index += 1;
    } else if (arg === "--operation") {
      args.operationId = valueOf(argv, index, arg, "a card refund's id");
      index += 1;
    } else if (arg === "--procedure") {
      const procedure = valueOf(argv, index, arg, "A, B or C").toUpperCase() as DeadCardRefundRepairProcedure;
      if (!PROCEDURES.includes(procedure)) throw new Error("--procedure takes A, B or C.");
      args.procedure = procedure;
      index += 1;
    } else if (arg === "--actor") {
      args.actorMemberId = valueOf(argv, index, arg, "a member id");
      index += 1;
    } else if (arg === "--note") {
      args.note = valueOf(argv, index, arg, 'a reason in quotes, such as --note "Checked with the treasurer"');
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const OUTCOMES: Record<DeadCardRefundRepairReport["outcome"], string> = {
  "report-only": "Report only. Nothing was written.",
  "would-write": "Dry run. Nothing was written. With --apply it would write:",
  written: "Written:",
  "nothing-to-do": "Nothing to do. Nothing was written.",
  refused: "Refused. Nothing was written.",
};

function printReport(report: DeadCardRefundRepairReport) {
  console.log(`Card refund ${report.operationId}, procedure ${report.procedure} (${report.mode})`);
  if (report.row) {
    const { row } = report;
    console.log(`  Row: ${row.type}, ${row.status}, ${row.kind}, ${formatCentsPlain(row.amountCents)}${row.givenUp ? ", given up on" : ""}`);
    console.log(`  Booking ${row.bookingId}, payment ${row.paymentId}, card payment ${row.paymentIntentId}`);
  }
  if (report.owed) {
    console.log(`  Its own unsent: ${formatCentsPlain(report.owed.ownUnsentCents)}. Reads as owed: ${formatCentsPlain(report.owed.owedCents)}.`);
  }
  for (const charge of report.charges) {
    console.log(
      `  Charge ${charge.paymentTransactionId}: took ${formatCentsPlain(charge.amountCents)}, refunded ${formatCentsPlain(charge.refundedAmountCents)}, holds ${formatCentsPlain(charge.heldCents)}`,
    );
  }
  console.log(OUTCOMES[report.outcome]);
  for (const message of report.messages) console.log(`  ${message}`);
  if (report.next) console.log(`Next: ${report.next}`);
  console.log("---BEGIN CARD REFUND REPAIR JSON---");
  console.log(JSON.stringify(report, null, 2));
  console.log("---END CARD REFUND REPAIR JSON---");
}

async function main() {
  const args = parseCardRefundRepairArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  if (args.bookingId) {
    if (args.operationId || args.apply) throw new Error("--booking only lists a booking's given-up card refunds. Run a procedure with --operation <id>.");
    const refunds = await givenUpCardRefundsOfBooking(args.bookingId);
    console.log(refunds.length === 0 ? `Booking ${args.bookingId} has no card refund Stripe gave up on.` : `Card refunds Stripe gave up on, booking ${args.bookingId}:`);
    for (const refund of refunds) {
      console.log(`  ${refund.operationId}  ${refund.type}  ${formatCentsPlain(refund.amountCents)}  raised ${refund.raisedAt.toISOString()}`);
    }
    return;
  }
  if (!args.operationId) throw new Error("--operation <id> is required (find it with --booking <booking id>).");
  const report = await repairDeadCardRefund({
    operationId: args.operationId,
    procedure: args.procedure,
    apply: args.apply,
    actorMemberId: args.actorMemberId,
    note: args.note,
    acknowledgeOtherRefundsCents: args.acknowledgeOtherRefundsCents,
  });
  printReport(report);
  if (report.outcome === "refused") process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect().catch(() => {});
    });
}

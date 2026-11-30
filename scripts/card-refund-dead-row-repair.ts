import "dotenv/config";

import { repairDeadCardRefund, type DeadCardRefundRepairReport } from "../src/lib/card-refund-dead-row-repair";
import {
  DEAD_CARD_REFUND_REPAIR_COMMAND,
  DEAD_CARD_REFUND_REPAIR_SECTION,
  type DeadCardRefundRepairProcedure,
} from "../src/lib/card-refund-repair-copy";
import { prisma } from "../src/lib/prisma";
import { formatCentsPlain } from "../src/lib/utils";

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
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id>
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure A
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure A --apply --note "<why>"
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure B
  ${DEAD_CARD_REFUND_REPAIR_COMMAND} --operation <id> --procedure B --apply --note "<why>"

Follow "${DEAD_CARD_REFUND_REPAIR_SECTION}" in docs/MAINTENANCE.md.

  --operation <id>   The card refund's id, as Stuck States links it.
  --procedure <A|B|C>
                     A lowers a superseded payment's refund to what its charge
                     still holds. B closes a refund that owes nothing and has
                     no Stripe refund matched to it. C only reports, and is the
                     default.
  --apply            Write. Without it nothing is written (a dry run).
  --note "<why>"     Required with --apply; kept on the audit row.

It reads Stripe, and for B the booking's Xero dry run. It never sends money,
never asks Stripe for a refund and never writes to Xero.`);
}

interface Args {
  operationId: string | null;
  procedure: DeadCardRefundRepairProcedure;
  apply: boolean;
  note: string | null;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { operationId: null, procedure: "C", apply: false, note: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--apply") {
      args.apply = true;
    } else if (arg === "--dry-run") {
      args.apply = false;
    } else if (arg === "--operation") {
      args.operationId = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === "--procedure") {
      const procedure = (argv[index + 1] ?? "").toUpperCase() as DeadCardRefundRepairProcedure;
      if (!PROCEDURES.includes(procedure)) throw new Error("--procedure takes A, B or C.");
      args.procedure = procedure;
      index += 1;
    } else if (arg === "--note") {
      args.note = argv[index + 1] ?? null;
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
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  if (!args.operationId) throw new Error("--operation <id> is required.");
  const report = await repairDeadCardRefund({
    operationId: args.operationId,
    procedure: args.procedure,
    apply: args.apply,
    note: args.note,
  });
  printReport(report);
  if (report.outcome === "refused") process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });

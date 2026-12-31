/**
 * `pnpm run booking-ledger:census` — the booking ledger's cut-over gate
 * (#3583, `INV-MONEY-037`; design `docs/design/booking-ledger.md` §6).
 *
 * READ-ONLY. One repeatable-read, READ ONLY snapshot of the database named by
 * DATABASE_URL; it writes nothing, repairs nothing and calls no provider. Run
 * it under a SELECT-only role against production (docs/MAINTENANCE.md).
 *
 *   pnpm run booking-ledger:census                 # the summary
 *   pnpm run booking-ledger:census --json          # the whole report as JSON
 *   pnpm run booking-ledger:census --fail-on-gap   # exit 2 unless GATE_OPEN
 *   pnpm run booking-ledger:census --acknowledged <owner-file.json>
 *   pnpm run booking-ledger:census --write-acknowledgement-draft <new-file.json>
 *
 * The draft is the one thing this command writes, and only to a local file it
 * creates (never over an existing one); the database snapshot is unchanged.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

import { Prisma } from "@prisma/client";

import type { ClubFormat } from "../src/lib/club-format";
import { getClubFormat } from "../src/lib/club-format-settings";
import {
  draftBookingLedgerAcknowledgements,
  parseBookingLedgerAcknowledgements,
  type BookingLedgerAcknowledgementDraft,
  type BookingLedgerCensusReport,
} from "../src/lib/booking-ledger-projection-census-report";
import { censusBookingLedgerProjection } from "../src/lib/booking-ledger-projection-census-store";
import { bookingJournalInactiveReason, listUnjournaledCreditRows, readCreditBalanceCensus, type CreditBalanceCensus, type CreditBalanceDifference, type UnjournaledCreditFinding } from "../src/lib/member-money";
import { withReadOnlySnapshot } from "../src/lib/read-only-snapshot";
import { prisma } from "../src/lib/prisma";
import { formatCents, formatSignedCents } from "../src/lib/utils";

const USAGE = `Usage:
  pnpm run booking-ledger:census [--json] [--fail-on-gap] [--acknowledged <file.json>]
                                 [--write-acknowledgement-draft <new-file.json>]

  --json                 Print the whole report (every disagreement, class
                         instance, coverage gap and integrity finding) as JSON,
                         with unjournaledCredit and creditBalance.
  --fail-on-gap          Exit with status 2 unless the verdict is GATE_OPEN.
  --acknowledged <file>  The owner's acknowledgements: a JSON array of
                         {bookingId, identity or class, cents, reference}. An
                         entry matching a disagreement or class instance to the
                         cent no longer holds the gate; a mismatched one is
                         reported stale and still holds it, and so does one
                         that matches no finding.
  --write-acknowledgement-draft <file>
                         Write a DRAFT acknowledgement file, in the format
                         --acknowledged reads: one entry, to the cent, per
                         class instance not yet acknowledged. It leaves out
                         KNOWN_DEFECT_HISTORY (each is dealt with on #3583)
                         and every disagreement, coverage gap and integrity
                         finding. Refuses to overwrite an existing file.
  --help, -h      Show this help.

Read-only: one snapshot, no writes, no provider calls.`;

/** Local output only; `wx` refuses an existing file even if one appeared mid-run. */
function writeDraft(path: string, draft: BookingLedgerAcknowledgementDraft): string {
  writeFileSync(path, `${JSON.stringify(draft.entries, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  const lines = [`Draft acknowledgement file written to ${path}: ${draft.entries.length} entr${draft.entries.length === 1 ? "y" : "ies"}. Review every line before passing it to --acknowledged.`];
  for (const left of draft.excluded) {
    lines.push(`  Left out: ${left.instances} ${left.class} instance(s) on ${left.bookings} booking(s): ${left.reason}.`);
  }
  lines.push("  Never drafted: disagreements, which hold the gate until fixed or signed off by an entry you add; coverage gaps and integrity findings, which hold it until fixed.");
  return lines.join("\n");
}

function parseArgs(argv: readonly string[]): { json: boolean; failOnGap: boolean; acknowledged: string | null; draft: string | null } {
  const options = { json: false, failOnGap: false, acknowledged: null as string | null, draft: null as string | null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (arg === "--json") options.json = true;
    else if (arg === "--fail-on-gap") options.failOnGap = true;
    else if (arg === "--acknowledged" && argv[index + 1]) options.acknowledged = argv[(index += 1)]!;
    else if (arg === "--write-acknowledgement-draft" && argv[index + 1]) options.draft = argv[(index += 1)]!;
    else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  return options;
}

/** At most this many example booking ids per list in the summary; --json prints them all. */
const EXAMPLES = 10;

function examples(ids: readonly string[]): string {
  if (ids.length === 0) return "";
  const shown = ids.slice(0, EXAMPLES).join(", ");
  return ids.length > EXAMPLES ? ` (e.g. ${shown}, …)` : ` (${shown})`;
}

function summary(report: BookingLedgerCensusReport, format: ClubFormat): string {
  const money = (cents: number) => formatCents(cents, format);
  const out: string[] = [];
  out.push("Booking ledger projection census (#3583) — READ ONLY, nothing was changed.");
  out.push("");
  const { population } = report;
  out.push(`Bookings: ${population.bookings}   with ledger lines: ${population.bookingsWithLines}   lines: ${population.lines}`);
  out.push("");
  out.push("Identity          applicable    agree  disagree  classified  coverage");
  for (const [identity, tally] of Object.entries(report.identities)) {
    out.push(
      `${identity.padEnd(16)} ${String(tally.applicable).padStart(11)} ${String(tally.agree).padStart(8)} ${String(tally.disagree).padStart(9)} ${String(tally.classified).padStart(11)} ${String(tally.coverage).padStart(9)}`,
    );
  }
  out.push(
    "  JOURNAL (#4627): the member-money journal's live charge components against the legacy lines it bridges, for each booking whose confirmation it holds and has linked; a booking confirmed before it is back-posted whole by M9 and not compared",
  );
  out.push(
    "  JOURNAL_PENDING (#4628), in place of JOURNAL for a bank-transfer booking charged at its binding moment and not yet confirmed on the ledger: the journal's live charge against the booking's final price plus the change fees on its payment, or, once cancelled, the kept figure its CANCELLED snapshot froze; acknowledge a disagreement to the cent with identity JOURNAL_PENDING",
  );
  out.push(
    "  JOURNAL_REFUND_PAYABLE (#5185, report v3): the journal's open refund payable against what the legacy records still owe back on the debts it holds - each hand-back task whose debt posted, at what it still owes, plus each open card refund row whose debt is still live, at its slices not yet made (a row left on a debt since reversed, such as a kept late capture's, counts nothing), plus each late capture held open for the treasurer whose capture-return debt posted and no such row pays, at its task's amount; the hand-back classes (HAND_BACK_*, KEEP_WITHOUT_EVENT) are listed under integrity, and so is REFUND_PAYABLE_UNBALANCED (#5668), a refund debt below zero or out of balance between its members, which this total cannot always show (member-money:refund-reservations --dry-run lists each member's share)",
  );
  const strands = report.info.ibUnallocatedAppliedCredit;
  out.push(
    `  CREDIT_APPLIED, information (#1620): internet-banking applied credit no Xero note allocates — realized ${strands.realized.bookings} (${money(strands.realized.cents)})${examples(strands.realized.items.map((item) => item.bookingId))}, unverified (no current receipt or manual settlement proves the invoice paid; not asserted unpaid, #3632) ${strands.unverified.bookings} (${money(strands.unverified.cents)})${examples(strands.unverified.items.map((item) => item.bookingId))}`,
  );
  out.push("");
  out.push("Coverage (holds the gate):");
  for (const [kind, ids] of Object.entries(report.coverage)) out.push(`  ${kind.padEnd(24)} ${ids.length}${examples(ids)}`);
  const unpostable = report.info.groupSettlementUnpostable;
  if (report.coverage.GROUP_SETTLEMENT_UNPOSTABLE.length > 0) {
    out.push(
      `    GROUP_SETTLEMENT_UNPOSTABLE: refused by the back-post (correct the history) ${unpostable.REFUSED.length}; posts with a class (run the back-post, then acknowledge it) ${unpostable.POSTS_WITH_CLASS.length}; posts but would not agree (correct the history) ${unpostable.POSTS_NOT_AGREEING.length}`,
    );
  }
  out.push("");
  out.push("Integrity (holds the gate):");
  for (const [kind, count] of Object.entries(report.integrity.counts)) out.push(`  ${kind.padEnd(25)} ${count}`);
  const stats = report.integrity.info.tableStatistics;
  out.push(`  information: ${report.integrity.info.unkeyedLines} line(s) posted before keys existed; table statistics ${stats ? `inserted ${stats.inserts}, updated ${stats.updates}, deleted ${stats.deletes}` : "unavailable"}`);
  out.push("");
  out.push("Named classes (each instance holds the gate until acknowledged, save a class marked LISTED ONLY):");
  for (const [name, entry] of Object.entries(report.classes)) {
    if (entry.bookings === 0) continue;
    const gate = entry.holdsGate ? `  ${entry.unacknowledged} unacknowledged` : "  LISTED ONLY";
    out.push(`  ${name.padEnd(36)} ${entry.bookings}${gate}${examples([...new Set(entry.instances.map((instance) => instance.bookingId))])}`);
  }
  out.push(`  information: RETAINED_COLLECTED ${report.info.retainedCollected.bookings} (${money(report.info.retainedCollected.cents)})`);
  out.push("");
  const { acknowledged } = report;
  out.push(`Acknowledged by the owner (no longer holds the gate): ${acknowledged.matched.length}`);
  for (const entry of acknowledged.matched) out.push(`  ${entry.bookingId}  ${entry.identity ?? entry.class}  ${money(entry.cents)}  ${entry.reference}`);
  for (const entry of acknowledged.stale) {
    out.push(`  STALE: ${entry.bookingId}  ${entry.identity ?? entry.class}  signed off at ${money(entry.cents)}, now ${entry.foundCents.map(money).join(" / ")} — still holds the gate`);
  }
  // A booking with any coverage gap is not judged whole, so its finding may only be waiting for the back-post, which needs the entry (#4521).
  const waiting = new Set(Object.values(report.coverage).flat());
  for (const entry of acknowledged.unmatched) {
    const next = waiting.has(entry.bookingId) ? "keep it: the back-post has not posted all of this booking; run the back-post with this file first" : "remove it from the file";
    out.push(`  UNMATCHED: ${entry.bookingId}  ${entry.identity ?? entry.class}  ${money(entry.cents)} matches no finding — holds the gate; ${next}`);
  }
  out.push("");
  out.push(`Unclassified disagreements: ${report.disagreements.length}`);
  for (const row of report.disagreements.slice(0, EXAMPLES * 2)) {
    out.push(`  ${row.bookingId}  ${row.identity}  column ${money(row.columnCents)}  ledger ${money(row.ledgerCents)}  delta ${formatSignedCents(row.deltaCents, format)}`);
  }
  if (report.disagreements.length > EXAMPLES * 2) out.push("  … (--json for all)");
  out.push("");
  out.push(`VERDICT: ${report.verdict}   (unacknowledged class instances: ${report.unacknowledgedClassInstances})`);
  for (const reason of report.gateClosedBecause) out.push(`  - ${reason}`);
  return out.join("\n");
}

/** A credit row with no journal event, classed, and why the door would leave it. Not a gate. */
function unjournaledCreditSection(rows: readonly UnjournaledCreditFinding[]): string {
  const out = ["", `Unjournaled member credit (M9 back-posts these; they do not hold the gate): ${rows.length}`];
  for (const row of rows.slice(0, EXAMPLES)) {
    out.push(`  ${row.creditId}  ${row.class}  ${row.reason}`);
  }
  if (rows.length > EXAMPLES) out.push("  … (--json for all)");
  return out.join("\n");
}

function describeDifference(row: CreditBalanceDifference, money: (cents: number) => string): string {
  const member = `member ${row.memberId ?? "(none)"}`;
  switch (row.class) {
    case "MEMBER_BALANCE_UNEXPLAINED":
      return `${member}  credit rows ${money(row.rowCents)}  waiting ${money(row.waitingCents)}  journal ${money(row.journalCents)}  unexplained ${money(row.differenceCents)}`;
    case "ROW_CENTS_DIFFER":
      return `${member}  row ${row.creditId}  row ${money(row.rowCents)}  journal ${money(row.journalCents)}`;
    case "JOURNAL_LOT_WITHOUT_ROW":
      return `${member}  lot ${row.creditLotId}  journal ${money(row.journalCents)}`;
    case "LOT_ON_ANOTHER_MEMBER":
      return `${member}  lot ${row.creditLotId}, whose row names member ${row.rowMemberId}  journal ${money(row.journalCents)}`;
  }
}

/** #4517: each member's credit rows against the journal's credit for them. Not a gate. */
function creditBalanceSection(census: CreditBalanceCensus, format: ClubFormat): string {
  const money = (cents: number) => formatSignedCents(cents, format);
  const out = [
    "", `Member credit, rows against the journal (does not hold the gate): ${census.differences.length} difference(s)`,
    `  members ${census.members}, credit rows ${census.rows}, journal lots ${census.lots}; rows ${money(census.rowCents)}, waiting for M9 ${money(census.waitingCents)}, journal ${money(census.journalCents)}`,
  ];
  for (const row of census.differences.slice(0, EXAMPLES * 2)) out.push(`  ${row.class}  ${describeDifference(row, money)}`);
  if (census.differences.length > EXAMPLES * 2) out.push("  … (--json for all)");
  if (census.waiting.length > 0) out.push("  waiting for M9, per member, newest first (not a difference):");
  for (const row of census.waiting.slice(0, EXAMPLES)) out.push(`    member ${row.memberId}  ${row.class}  ${row.reason}  ${row.rows} row(s)  ${money(row.cents)}  newest ${row.newestAt.toISOString()}`);
  if (census.waiting.length > EXAMPLES) out.push("    … (--json for all)");
  return out.join("\n");
}

/** Both credit reads, of one snapshot, so a row posted between them is never both waiting and in the journal. A failure is reported, never thrown. */
async function readCreditCensus(): Promise<{ unjournaled?: UnjournaledCreditFinding[]; balance?: CreditBalanceCensus; error?: string }> {
  const credit: { unjournaled?: UnjournaledCreditFinding[]; balance?: CreditBalanceCensus; error?: string } = {};
  try {
    await withReadOnlySnapshot(prisma, async (tx) => {
      const unjournaled = await listUnjournaledCreditRows(tx);
      credit.unjournaled = unjournaled;
      credit.balance = await readCreditBalanceCensus(tx, unjournaled);
    }, { timeout: 120_000 });
  } catch (error: unknown) {
    credit.error = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Member credit census failed; the booking-ledger gate is unchanged: ${credit.error}\n`);
  }
  return credit;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  // Refuse before reading anything; the write itself refuses again (`wx`).
  if (options.draft && existsSync(options.draft)) throw new Error(`Refusing to overwrite ${options.draft}: write the draft to a new file.`);
  // The club's currency (#3565), read once, outside the snapshot. JSON keeps integer cents.
  const format = await getClubFormat();
  const acknowledgements = options.acknowledged ? parseBookingLedgerAcknowledgements(readFileSync(options.acknowledged, "utf8")) : [];
  // #4627: a club whose currency no card can be charged in has an inactive journal; one finding says so.
  const report = await censusBookingLedgerProjection(prisma, { acknowledgements, journalInactive: bookingJournalInactiveReason(format) });
  // The gate report is printed before the credit walk. That walk is not a gate, and a slow history must not swallow the verdict.
  if (!options.json) process.stdout.write(`${summary(report, format)}\n`);
  const credit = await readCreditCensus();
  // The list may have been read before the comparison failed; it is then still printed.
  const unjournaledCreditError = credit.unjournaled ? undefined : credit.error;
  const creditBalanceError = credit.balance ? undefined : credit.error;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      ...report,
      unjournaledCredit: credit.unjournaled ?? [], ...(unjournaledCreditError ? { unjournaledCreditError } : {}),
      creditBalance: credit.balance ?? null, ...(creditBalanceError ? { creditBalanceError } : {}),
    }, null, 2)}\n`);
  } else {
    process.stdout.write(credit.unjournaled ? `${unjournaledCreditSection(credit.unjournaled)}\n`
      : `\nUnjournaled member credit (M9 back-posts these; they do not hold the gate): unavailable (${unjournaledCreditError})\n`);
    process.stdout.write(credit.balance ? `${creditBalanceSection(credit.balance, format)}\n`
      : `\nMember credit, rows against the journal (does not hold the gate): unavailable (${creditBalanceError})\n`);
  }
  if (options.draft) process.stderr.write(`${writeDraft(options.draft, draftBookingLedgerAcknowledgements(report))}\n`);
  if (options.failOnGap && report.verdict !== "GATE_OPEN") process.exitCode = 2;
}

main()
  .catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2021") {
      const table = typeof error.meta?.table === "string" ? ` (${error.meta.table})` : "";
      process.stderr.write(
        `A table the census reads does not exist in this database${table}: it predates the booking ledger's migrations (#3580). Run \`prisma migrate deploy\`, or point DATABASE_URL at a migrated copy, and run the census again.\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

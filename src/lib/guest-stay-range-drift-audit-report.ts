/**
 * The guest stay-range drift audit's report and command-line flags
 * (`INV-DATE-012`). What counts as drift lives in
 * `guest-stay-range-drift-audit.ts`; this module only presents a result.
 * `--summary` prints counts alone; the list carries booking references.
 */
import type { GuestStayRangeDriftAuditResult, StayRangeDates } from "@/lib/guest-stay-range-drift-audit";

/** The report's last line, whatever it found: the operator's proof it wrote nothing. */
export const GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED = "Nothing was changed.";

function describeRange(range: StayRangeDates): string {
  return `${range.stayStart} to ${range.stayEnd}`;
}

/**
 * The report. The first line carries the counts and the last line is always
 * {@link GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED}; `summaryOnly` drops the list.
 */
export function formatGuestStayRangeDriftReport(
  result: GuestStayRangeDriftAuditResult,
  options: { summaryOnly?: boolean } = {},
): string {
  const judged = result.guestsChecked - result.guestsWithoutNights;
  const lines = [
    `Guest stay-range drift audit (INV-DATE-012) - read only: ${result.drifted.length} drifted of ${judged} guest(s) with nights; ${result.guestsWithoutNights} guest(s) without nights not judged.`,
    "",
    "A guest's stored stay range should run from its earliest night to the morning after its latest.",
    "Ranges are half-open: the end date is the morning the guest leaves, not a night stayed.",
  ];
  if (!options.summaryOnly && result.drifted.length > 0) {
    lines.push(
      "",
      "## Drifted guests - booking references: keep this off the public repository and issues",
      "  reference | booking | guest | status | stored range | range the nights imply",
    );
    for (const row of result.drifted) {
      const status = row.deleted ? `${row.status} (deleted)` : row.status;
      lines.push(
        `  ${row.reference} | ${row.bookingId} | ${row.guestId} | ${status} | ${describeRange(row.stored)} | ${describeRange(row.fromNights)}`,
      );
    }
    lines.push("", "Any repair is a separate owner decision.");
  }
  lines.push("", GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED);
  return lines.join("\n");
}

export interface GuestStayRangeDriftAuditArgs {
  help: boolean;
  json: boolean;
  summary: boolean;
}

/**
 * The CLI's flags. Anything else throws, `--apply` included: this audit has no
 * write path to switch on.
 */
export function parseGuestStayRangeDriftAuditArgs(
  argv: readonly string[],
): GuestStayRangeDriftAuditArgs {
  const args: GuestStayRangeDriftAuditArgs = { help: false, json: false, summary: false };
  for (const arg of argv) {
    // A POSIX shell forwards a literal `--` if somebody writes one.
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--summary") args.summary = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (args.json && args.summary) {
    throw new Error("--summary prints counts only; --json carries every drifted guest's ids. Choose one.");
  }
  return args;
}

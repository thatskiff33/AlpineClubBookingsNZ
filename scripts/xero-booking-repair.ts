import "dotenv/config";
import { formatBookingXeroRepairHumanSummary, runBookingXeroRepair } from "../src/lib/xero-booking-repair";
import { prisma } from "../src/lib/prisma";
import { parseRepairScopeDay } from "../src/lib/xero-booking-repair-utils";
import { getClubFormat } from "../src/lib/club-format-settings";

function printUsage() {
  console.log(`Usage:
  pnpm run xero:booking-repair --dry-run
  pnpm run xero:booking-repair --booking <bookingId> --dry-run
  pnpm run xero:booking-repair --apply
  pnpm run xero:booking-repair --from <YYYY-MM-DD> --to <YYYY-MM-DD> --apply
  pnpm run xero:booking-repair --apply --apply-action <actionKey>
  pnpm run xero:booking-repair --apply --apply-action <historical-card-refund-key> --credit-note-number <number> --actor <member id>

--apply-action executes ONE not-safeToAutoApply action you have verified from
a prior dry-run report (repeatable; exact action key match; requires --apply).
A historical card refund (HISTORICAL_CARD_REFUND_MISSING_NOTE) is never run by
a plain --apply. Record it only with that one action key plus
--credit-note-number, the number of the credit note you already raised in Xero,
and --actor, your member id. The app does not create the note.
`);
}

/**
 * The club calendar day an operator typed, kept as `yyyy-MM-dd` (#2868).
 *
 * It used to return `new Date(`${trimmed}T00:00:00`)` — midnight in whatever
 * zone the process is pinned to — and the sweep then bound that one instant
 * against both a `@db.Date` column and three `DateTime` ones. A calendar day
 * has no zone, so it is carried as the day it is and each bound is derived
 * where the column is known (`buildScopeWhere` in
 * `src/lib/xero-booking-repair-load.ts`).
 *
 * `parseRepairScopeDay` is shared with `buildScopeWhere`, so the sweep cannot be
 * handed a day this would have rejected. **It is STRICTER than what this
 * validated before, which is a real change to what the CLI accepts** — see its
 * docblock for the measured table. Briefly: `--from 2026-04-01 --to 2026-04-31`
 * used to be accepted and swept silently through 1 May, because a `Date` built
 * from out-of-range parts rolls over instead of failing; it now exits 1 with a
 * message naming the flag and the value.
 */
function parseDateInput(value: string, name: string) {
  return parseRepairScopeDay(value, name);
}

function parseArgs(argv: string[]) {
  const options: {
    apply: boolean;
    bookingId?: string;
    /** Inclusive club calendar days, `yyyy-MM-dd` (#2868). */
    from?: string;
    to?: string;
    all: boolean;
    applyActionKeys: string[];
    creditNoteNumber?: string;
    actorMemberId?: string;
  } = {
    apply: false,
    all: false,
    applyActionKeys: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    }

    if (arg === "--apply") {
      options.apply = true;
      continue;
    }

    if (arg === "--apply-action") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--apply-action requires an action key value.");
      }
      options.applyActionKeys.push(value);
      index += 1;
      continue;
    }

    if (arg === "--credit-note-number") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--credit-note-number requires the credit note's number as Xero shows it.");
      }
      options.creditNoteNumber = value;
      index += 1;
      continue;
    }

    if (arg === "--actor") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--actor requires the member id of the person recording the credit note.");
      }
      options.actorMemberId = value;
      index += 1;
      continue;
    }

    if (arg === "--dry-run") {
      options.apply = false;
      continue;
    }

    if (arg === "--all") {
      options.all = true;
      continue;
    }

    if (arg === "--booking") {
      const nextValue = argv[index + 1];
      if (!nextValue) {
        throw new Error("--booking requires a booking id.");
      }
      options.bookingId = nextValue;
      index += 1;
      continue;
    }

    if (arg === "--from") {
      const nextValue = argv[index + 1];
      if (!nextValue) {
        throw new Error("--from requires a YYYY-MM-DD date.");
      }
      options.from = parseDateInput(nextValue, "--from");
      index += 1;
      continue;
    }

    if (arg === "--to") {
      const nextValue = argv[index + 1];
      if (!nextValue) {
        throw new Error("--to requires a YYYY-MM-DD date.");
      }
      options.to = parseDateInput(nextValue, "--to");
      index += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  // Both are validated `yyyy-MM-dd`, whose lexicographic order IS its calendar
  // order (fixed-width, most significant field first).
  if (options.from && options.to && options.from > options.to) {
    throw new Error("--from must be on or before --to.");
  }

  if (!options.bookingId && !options.from && !options.to) {
    options.all = true;
  }

  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.applyActionKeys.length > 0 && !args.apply) {
    throw new Error("--apply-action requires --apply.");
  }

  // The club's format (#3565), resolved once per run.
  const format = await getClubFormat();
  const report = await runBookingXeroRepair(format, {
    apply: args.apply,
    applyActionKeys: args.applyActionKeys,
    creditNoteNumber: args.creditNoteNumber,
    actorMemberId: args.actorMemberId,
    scope: {
      bookingId: args.bookingId,
      from: args.from,
      to: args.to,
      all: args.all,
    },
  });

  console.log(formatBookingXeroRepairHumanSummary(report));

  if (report.summary.unmatchedForcedActionKeys.length > 0) {
    console.warn(
      `WARNING: --apply-action key(s) matched no planned action (typo or stale amount) — nothing was executed for: ${report.summary.unmatchedForcedActionKeys.join(", ")}`
    );
  }
  console.log("");
  console.log("---BEGIN XERO BOOKING REPAIR JSON---");
  console.log(JSON.stringify(report, null, 2));
  console.log("---END XERO BOOKING REPAIR JSON---");
}

main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Unknown xero-booking-repair error"
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });

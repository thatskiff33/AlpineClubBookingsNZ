/**
 * THE NIGHTLY BOOKING MONEY CHECK'S FINDINGS AND SUMMARY (#4910,
 * `INV-PAY-166`).
 *
 * Pure. The booking-ledger census (`INV-MONEY-037`) and the booking-money
 * reconciliation census (`INV-MONEY-031`) decide what is wrong; this module
 * only lists what they reported and cuts it down to the bounded summary the
 * nightly job stores on its `CronJobRun` row. Its one choice is which known
 * classes Stuck States leaves out (#6181). It holds no census rule and no
 * class of its own (`INV-SSOT`): every name in a summary is the census's.
 *
 * One home for both directions: the job builds a summary with
 * `summarizeBookingMoneyCensus` and the stuck-state dashboard reads the stored
 * JSON back with `parseBookingMoneyCensusSummary`, so the two cannot disagree
 * about its shape.
 *
 * A FINDING is one census class on one booking (or one refund debt: below). The server holds no owner
 * acknowledgement file, so the census runs with none and reports everything:
 * - `disagreement`, `coverage`, `integrity`: the records disagree, or the
 *   census could not prove they agree. This is DRIFT.
 * - `gate`: the census closed its gate for a reason none of the others names
 *   (`gateClosedBecause`); one finding per reason, so a closed gate is never a
 *   clean night. Also DRIFT.
 * - `class`: an instance of a known class the owner acknowledges booking by
 *   booking with the operator command. Known history, not a new emergency, and
 *   never emailed (owner decision, 28 Nov 2026).
 * Classes the census only lists (`classGateRule` `OPEN`) are not findings.
 *
 * ONE CLASS IS FOUND PER REFUND DEBT, NOT PER BOOKING (#5668):
 * `REFUND_PAYABLE_UNBALANCED` is a refund debt below zero, or out of balance
 * between its members. One booking can hold two such debts, so each has
 * its own finding, and one debt seen from two bookings is still one. The
 * summary keeps those the owner's repair can close apart from those that need
 * a person, and says what to do about each.
 */
import { z } from "zod";

import {
  BOOKING_LEDGER_CENSUS_CLASSES,
  BOOKING_LEDGER_COVERAGE_KINDS,
  type BookingLedgerCensusClass,
} from "@/lib/booking-ledger-projection-census-classes";
import { REFUND_FAMILY_CENSUS_COMMAND, REFUND_FAMILY_REPAIR_COMMAND } from "@/lib/booking-money-census-job";
import type { BookingLedgerCensusReport } from "@/lib/booking-ledger-projection-census-report";
import {
  BOOKING_MONEY_RECONCILIATION_REASON_ORDER,
  type BookingMoneyReconciliationSummary,
} from "@/lib/booking-money-reconciliation";

/** The most booking ids a summary, an alert or a dashboard item names for one class. */
export const BOOKING_MONEY_CENSUS_IDS_PER_CLASS = 20;

/** What a run whose alert reached nobody says on Background Jobs. */
const BOOKING_MONEY_CENSUS_ALERT_FAILED_WARNING =
  "The alert for new findings could not be sent: the send failed, or no admin is set to receive it. A later run tries again. The findings are on the Stuck States page.";

const FINDING_GROUPS = ["disagreement", "coverage", "integrity", "gate", "class"] as const;
export type BookingMoneyCensusFindingGroup = (typeof FINDING_GROUPS)[number];

export type BookingMoneyCensusFinding = {
  group: BookingMoneyCensusFindingGroup;
  /** `<group>:<the census's own name>`, for example `disagreement:CAPTURED`. */
  class: string;
  /** Empty for a finding about the club, not one booking (`JOURNAL_INACTIVE`). */
  bookingId: string;
  /** `REFUND_PAYABLE_UNBALANCED` only: the debt's root key and whether the owner's repair can close it. */
  refundDebt?: { rootKey: string; repairable: boolean };
};

/** Whether a finding is drift: the records disagree, not a known class awaiting the owner. */
export function isBookingMoneyCensusDrift(finding: Pick<BookingMoneyCensusFinding, "group">): boolean {
  return finding.group !== "class";
}

/**
 * The known classes whose difference is accounted for with nothing to do in the
 * app, so Stuck States leaves them out (owner, 29 Dec 2026, #6181): a refund
 * given as account credit, which its own credit row explains, and a booking with
 * no payment recorded as received, whose payment shows only a face amount. The
 * census names either only where it explains the difference to the cent. The
 * nightly run still records them, and each still holds the operator census's
 * gate until the owner acknowledges it; this decides only what the page lists.
 */
const ACCOUNTED_FOR_CLASSES: readonly BookingLedgerCensusClass[] = ["NOTHING_CAPTURED", "REFUND_MIRROR_CREDIT_ALLOCATION"];

/** Whether a finding is a known class that needs nothing done in the app (`ACCOUNTED_FOR_CLASSES`). */
export function isBookingMoneyCensusAccountedFor(finding: Pick<BookingMoneyCensusFinding, "class">): boolean {
  return ACCOUNTED_FOR_CLASSES.some((name) => finding.class === `class:${name}`);
}

/**
 * Every finding in a booking-ledger census report, one per class and booking
 * (per debt, for a refund debt out of balance), in the report's own order. Reads the report; decides nothing. A closed gate
 * with no other finding becomes one `gate` finding per `gateClosedBecause`
 * reason, so this list is empty exactly when the census's verdict is open.
 */
export function listBookingMoneyCensusFindings(report: BookingLedgerCensusReport): BookingMoneyCensusFinding[] {
  const seen = new Set<string>();
  const findings: BookingMoneyCensusFinding[] = [];
  const add = (group: BookingMoneyCensusFindingGroup, name: string, bookingId: string, refundDebt?: BookingMoneyCensusFinding["refundDebt"]) => {
    const finding = { group, class: `${group}:${name}`, bookingId, ...(refundDebt ? { refundDebt } : {}) };
    const key = bookingMoneyCensusAlertKey(finding);
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };
  for (const row of report.disagreements) add("disagreement", row.identity, row.bookingId);
  for (const kind of BOOKING_LEDGER_COVERAGE_KINDS) {
    for (const bookingId of report.coverage[kind]) add("coverage", kind, bookingId);
  }
  for (const finding of report.integrity.findings) {
    add("integrity", finding.kind, finding.bookingId,
      finding.kind === "REFUND_PAYABLE_UNBALANCED" ? { rootKey: finding.lineId, repairable: finding.repairable === true } : undefined);
  }
  for (const name of BOOKING_LEDGER_CENSUS_CLASSES) {
    const censusClass = report.classes[name];
    if (!censusClass.holdsGate) continue;
    for (const instance of censusClass.instances) {
      if (!instance.acknowledged) add("class", name, instance.bookingId);
    }
  }
  if (report.verdict === "GATE_CLOSED" && findings.length === 0) {
    for (const reason of report.gateClosedBecause) add("gate", reason, "");
  }
  return findings;
}

/**
 * The once-ever alert key for one finding (`AlertCooldown.key`): the class and
 * the booking, so a finding alerts the first night it is seen and never again.
 * A refund debt out of balance is keyed by the debt instead, whatever booking
 * it is seen from and whether or not it can be repaired.
 */
export function bookingMoneyCensusAlertKey(finding: Pick<BookingMoneyCensusFinding, "class" | "bookingId" | "refundDebt">): string {
  return `booking-money-census:${finding.class}:${finding.refundDebt?.rootKey ?? (finding.bookingId || "club")}`;
}

const classSummarySchema = z.object({
  class: z.string().min(1),
  group: z.enum(FINDING_GROUPS),
  /** `REFUND_PAYABLE_UNBALANCED` only, which has an entry for each: whether the owner's repair can close these debts. */
  repairable: z.boolean().optional(),
  /** Findings in this class: bookings (or refund debts), or 1 for a finding about the club. */
  count: z.number().int().nonnegative(),
  /** The first `BOOKING_MONEY_CENSUS_IDS_PER_CLASS` booking ids, never more. */
  bookingIds: z.array(z.string().min(1)).max(BOOKING_MONEY_CENSUS_IDS_PER_CLASS),
});

/** What one nightly run stores as `CronJobRun.resultSummary`: counts and a few ids, never the report. */
const summarySchema = z.object({
  /** The booking-ledger census's verdict, as the operator command prints it. */
  verdict: z.enum(["GATE_OPEN", "GATE_CLOSED"]),
  bookingsChecked: z.number().int().nonnegative(),
  /** Every finding: one per class and booking, or per refund debt (`REFUND_PAYABLE_UNBALANCED`). */
  findings: z.number().int().nonnegative(),
  /** The findings that are drift (`isBookingMoneyCensusDrift`). */
  drift: z.number().int().nonnegative(),
  /** The census's own count of known-class instances the owner has not acknowledged, one per identity. Stuck States counts what it lists instead. */
  unacknowledgedClassInstances: z.number().int().nonnegative(),
  /** Only classes with a finding, in the census's order. */
  classes: z.array(classSummarySchema),
  /** The booking-money reconciliation census's totals; it names no booking. */
  reconciliation: z.object({
    totalBookings: z.number().int().nonnegative(),
    reconciled: z.number().int().nonnegative(),
    unreconciled: z.number().int().nonnegative(),
    /** Only reasons with a booking. */
    byReason: z.record(z.string(), z.number().int().positive()),
  }),
  /** What the run did about drift findings it had not alerted before (known classes are never emailed); `failed` when the alert reached nobody or its step threw. */
  alert: z.object({ newFindings: z.number().int().nonnegative(), sent: z.boolean(), failed: z.boolean() }),
  /** Set when the alert step failed: admin cron health shows a run carrying one as a warning (#3663). */
  warning: z.string().min(1).optional(),
});
export type BookingMoneyCensusSummary = z.infer<typeof summarySchema>;
export type BookingMoneyCensusClassSummary = z.infer<typeof classSummarySchema>;

/** Findings grouped by class in their given order, each cut to the ids one class may name, and each id named once. */
export function summarizeBookingMoneyCensusClasses(
  findings: readonly BookingMoneyCensusFinding[],
): BookingMoneyCensusClassSummary[] {
  const byClass = new Map<string, BookingMoneyCensusClassSummary>();
  for (const finding of findings) {
    const repairable = finding.refundDebt?.repairable;
    const key = `${finding.class}:${repairable ?? ""}`;
    let entry = byClass.get(key);
    if (!entry) {
      entry = { class: finding.class, group: finding.group, ...(repairable === undefined ? {} : { repairable }), count: 0, bookingIds: [] };
      byClass.set(key, entry);
    }
    entry.count += 1;
    if (finding.bookingId && !entry.bookingIds.includes(finding.bookingId) && entry.bookingIds.length < BOOKING_MONEY_CENSUS_IDS_PER_CLASS) {
      entry.bookingIds.push(finding.bookingId);
    }
  }
  return [...byClass.values()];
}

export function summarizeBookingMoneyCensus(input: {
  ledger: Pick<BookingLedgerCensusReport, "verdict" | "population" | "unacknowledgedClassInstances">;
  money: BookingMoneyReconciliationSummary;
  findings: readonly BookingMoneyCensusFinding[];
  alert: BookingMoneyCensusSummary["alert"];
}): BookingMoneyCensusSummary {
  const { ledger, money, findings, alert } = input;
  return {
    verdict: ledger.verdict,
    bookingsChecked: ledger.population.bookings,
    findings: findings.length,
    drift: findings.filter(isBookingMoneyCensusDrift).length,
    unacknowledgedClassInstances: ledger.unacknowledgedClassInstances,
    classes: summarizeBookingMoneyCensusClasses(findings),
    reconciliation: {
      totalBookings: money.totalBookings,
      reconciled: money.byState.RECONCILED,
      unreconciled: money.byState.UNRECONCILED,
      byReason: Object.fromEntries(
        BOOKING_MONEY_RECONCILIATION_REASON_ORDER.filter((reason) => money.byReason[reason] > 0).map((reason) => [
          reason,
          money.byReason[reason],
        ]),
      ),
    },
    alert,
    ...(alert.failed ? { warning: BOOKING_MONEY_CENSUS_ALERT_FAILED_WARNING } : {}),
  };
}

/** A stored `resultSummary` read back, or null when it is not one this module wrote. */
export function parseBookingMoneyCensusSummary(value: unknown): BookingMoneyCensusSummary | null {
  const parsed = summarySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * One class's count and the ids it names, saying how many more there are: `21 (id1, ..., id20, and 1 more)`. Ids short
 * of the cap are all there are: a booking with two refund debts out of balance counts twice and is named once. So for
 * that class what is left over is debts, perhaps on a booking already named: `and 1 more refund debt`.
 */
export function bookingMoneyCensusClassFindings(entry: Pick<BookingMoneyCensusClassSummary, "count" | "bookingIds" | "repairable">): string {
  if (entry.bookingIds.length === 0) return String(entry.count);
  const more = entry.bookingIds.length < BOOKING_MONEY_CENSUS_IDS_PER_CLASS ? 0 : entry.count - entry.bookingIds.length;
  const what = entry.repairable === undefined ? "" : more === 1 ? " refund debt" : " refund debts";
  return `${entry.count} (${entry.bookingIds.join(", ")}${more > 0 ? `, and ${more} more${what}` : ""})`;
}

/** One class as a plain line: its name, then its count and ids. */
export function bookingMoneyCensusClassLine(entry: BookingMoneyCensusClassSummary): string {
  return `${describeBookingMoneyCensusClass(entry)}: ${bookingMoneyCensusClassFindings(entry)}`;
}

/**
 * `disagreement:CAPTURED` as an admin reads it: `CAPTURED disagreement`; a known class by its name alone; a gate reason
 * after `census gate closed:`; a refund debt out of balance with whether it can be repaired.
 */
export function describeBookingMoneyCensusClass(entry: Pick<BookingMoneyCensusClassSummary, "class" | "group" | "repairable">): string {
  const name = entry.class.slice(entry.group.length + 1);
  if (entry.group === "class") return name;
  if (entry.group === "gate") return `census gate closed: ${name}`;
  if (entry.group === "coverage") return `${name} coverage gap`;
  if (entry.repairable !== undefined) return `${name} ${entry.repairable ? "that can be repaired" : "that needs a person"}`;
  return `${name} ${entry.group}`;
}

/** What is wrong and what to do, for a class that says so itself; null for the rest, which the full report explains. */
export function bookingMoneyCensusClassAction(entry: Pick<BookingMoneyCensusClassSummary, "repairable">): string | null {
  if (entry.repairable === undefined) return null;
  return entry.repairable
    ? `To repair: after a member merge, a withdrawn refund debt was left on both member records, one owing less than nothing and the other owing the same amount. Nobody is paid or charged to put it right. The owner runs ${REFUND_FAMILY_CENSUS_COMMAND} on the server to see it, then ${REFUND_FAMILY_REPAIR_COMMAND} to close it and every other debt the first command lists as repairable.`
    : `Needs a person: a refund debt is below zero or does not balance between its members, and the owner's repair cannot close it. Do not pay or charge anyone because of this alert alone. Run ${REFUND_FAMILY_CENSUS_COMMAND} on the server to see each member's share, and report it to the developer as a defect.`;
}

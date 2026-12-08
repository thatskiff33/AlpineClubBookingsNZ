import "server-only";

import { randomUUID } from "node:crypto";

import type { GstAccountingBasis, GstReturnFrequency, Prisma } from "@prisma/client";

import { XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE } from "@/lib/admin-grant-credit-note-payload";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import { countBookingsAnchoredBetween } from "@/lib/booking-tax-anchor";
import {
  CLUB_TAX_SETTINGS_ID,
  ClubTaxTreatmentUnavailableError,
  clubTaxPeriodOn,
  loadClubTaxSchedule,
  requirePeriod,
  requireTaxRate,
  type ClubTaxPeriod,
  type ClubTaxSchedule,
} from "@/lib/club-tax-settings";
import {
  addCalendarDays,
  clubToday,
  compareCalendarDates,
  dateOnlyInstantOf,
  startOfClubDay,
  type CalendarDate,
  type ClubTimeZone,
} from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { countStripeFeeInputGstDatedBetween } from "@/lib/member-money";
import { loadEffectiveModuleFlagsStrict } from "@/lib/module-settings";
import { prisma } from "@/lib/prisma";
import { XERO_OUTBOX_ENTRANCE_FEE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { DEFAULT_XERO_OUTPUT_TAX_TYPE } from "@/lib/xero-tax-rendering";
import { xeroTaxCodeProblem } from "@/lib/xero-tax-rate-options";
import { readXeroTaxRates } from "@/lib/xero-tax-rates";

/**
 * THE ONE WRITER of the club's tax schedule (#4632, ALP-757), behind `PUT` and
 * `DELETE /api/admin/club-tax`. `club-tax-settings-one-writer-census.test.ts`
 * holds every other production path to reads. The route validates the body and
 * authorises a Full Admin; this decides what may change and records it.
 *
 * A SAVE CREATES OR EDITS ONE PERIOD, the `"default"` baseline included; a
 * delete removes a later period, never the baseline. Both are judged by what
 * they do to the TREATMENT on each date (registered, rate and Xero code: what a
 * document or a journal leg carries), comparing the schedule before and after:
 *
 * - a change that leaves every date's treatment as it was (a GST return record,
 *   or a period split in two) is allowed for any dates;
 * - a treatment change covering today or later must start tomorrow at the
 *   earliest, so nothing already made changes under it;
 * - a treatment change starting on or before today must also end by today, and
 *   is refused while any booking, subscription charge or operation-anchored
 *   Xero document anchors in its range, or a Stripe fee already posted as
 *   input GST is dated in it (the fee's own date, which can be later than
 *   the booking)
 *   (owner decision A: a charge keeps the treatment it was made under for its
 *   whole life, so its later documents must agree with those already sent).
 *   That is what lets a club record its past registrations on an empty club,
 *   or one whose history starts later, and never rewrites a charge's history.
 *
 * Moving the baseline later is the same rule: the dates it leaves become
 * untreated, which is a change. A registered period records its GST return
 * frequency and accounting basis; they are a record only.
 *
 * XERO MUST CARRY THE CODE, WHEN XERO IS ON. With the Xero module on, a period
 * whose treatment changes names a Xero tax type that Xero's own tax-rate list
 * shows active, usable on revenue and at the period's rate, read fresh and
 * BEFORE the transaction (`INV-LOCK-004`); an unreadable Xero refuses the save.
 * With it off nothing reads Xero, and a registered period keeps its stored code,
 * or takes the previous registered period's, or the default code: the code is
 * then only what Xero would be sent if the module is turned on.
 *
 * SERIALIZABLE, AND NO ADVISORY LOCK (`INV-LOCK-001`): one table plus its audit
 * row, the `writeClubFormat` shape. A treatment change touches only future dates,
 * which no charge anchors in yet, or a closed past range no charge anchors in;
 * the range is re-planned and the anchors counted again inside the transaction.
 * Booking and charge writers are not serializable with this one, so a charge
 * created just before the range's end and committed just after the count can
 * still slip in (the PR's stated limit); anything committed by then is counted.
 * Serializable aborts the loser of two saves; the route answers that, P2002 and
 * P2028 a retryable 503.
 */

/** A period as an admin saves it; the writer derives what an unregistered period stores. */
export interface ClubTaxPeriodInput {
  gstRegistered: boolean;
  taxRateBasisPoints: number;
  /** Read only when the Xero module is on; derived when it is off. */
  xeroTaxType: string | null;
  effectiveFrom: CalendarDate;
  returnFrequency: GstReturnFrequency | null;
  accountingBasis: GstAccountingBasis | null;
}

/** A run of dates whose treatment a save or delete would change: `until` is exclusive, null for open-ended. */
export interface ClubTaxChangedRange {
  from: CalendarDate;
  until: CalendarDate | null;
}

export type ClubTaxWriteRefusal =
  | { refused: "not-future"; earliest: CalendarDate }
  | {
    refused: "charges-in-range";
    from: CalendarDate;
    until: CalendarDate;
    bookings: number;
    subscriptionCharges: number;
    subscriptions: number;
    /** Entrance fee and account-credit Xero documents, which anchor on their own outbox operation. */
    xeroOperations: number;
    /** Stripe fee events (`stripe-fee:`) with an input-GST leg whose own club date falls in the range. */
    stripeFeeInputGst: number;
  }
  | { refused: "return-record-missing" }
  | { refused: "xero-code-missing" }
  | { refused: "xero-code"; message: string }
  | { refused: "xero-unreadable" }
  | { refused: "date-taken" }
  | { refused: "out-of-order" }
  | { refused: "unchanged" }
  | { refused: "not-found" }
  | { refused: "baseline" }
  | { refused: "stale" };

export type ClubTaxWriteOutcome = { changed: true; period: ClubTaxPeriod } | ClubTaxWriteRefusal;

/** The first club date a treatment change covering today or later may start on: tomorrow. */
export async function earliestClubTaxChangeDate(): Promise<CalendarDate> {
  return earliestChangeDateIn(await readClubTimeZoneOutsideRequest());
}

function earliestChangeDateIn(zone: ClubTimeZone): CalendarDate {
  return addCalendarDays(clubToday(zone), 1);
}

/** The treatment a date carries, as one comparable value: what a document or journal leg would show. */
function treatmentKey(schedule: ClubTaxSchedule, date: CalendarDate): string {
  let period: ClubTaxPeriod;
  try {
    period = clubTaxPeriodOn(schedule, date);
  } catch (error) {
    if (error instanceof ClubTaxTreatmentUnavailableError) return "none";
    throw error;
  }
  return period.gstRegistered ? `registered:${period.taxRateBasisPoints}:${period.xeroTaxType}` : "unregistered";
}

/**
 * Every run of dates whose treatment differs between two schedules. Both are
 * constant between start dates, so comparing each start date of either is
 * enough. The writer's date rules rest on it.
 */
function clubTaxChangedRanges(before: ClubTaxSchedule, after: ClubTaxSchedule): ClubTaxChangedRange[] {
  const starts = [...new Set([...before, ...after].map((period) => period.effectiveFrom))]
    .sort(compareCalendarDates);
  const ranges: ClubTaxChangedRange[] = [];
  starts.forEach((start, index) => {
    if (treatmentKey(before, start) === treatmentKey(after, start)) return;
    const until = starts[index + 1] ?? null;
    const last = ranges.at(-1);
    if (last && last.until === start) last.until = until;
    else ranges.push({ from: start, until });
  });
  return ranges;
}

/** Whether two periods carry the same treatment and the same GST return record. */
function samePeriodValues(a: ClubTaxPeriod, b: ClubTaxPeriod): boolean {
  return a.gstRegistered === b.gstRegistered
    && a.taxRateBasisPoints === b.taxRateBasisPoints
    && a.xeroTaxType === b.xeroTaxType
    && a.returnFrequency === b.returnFrequency
    && a.accountingBasis === b.accountingBasis;
}

type Plan =
  | { refusal: ClubTaxWriteRefusal }
  | { next: ClubTaxSchedule; replaced: ClubTaxPeriod | null; ranges: ClubTaxChangedRange[] };

/**
 * The schedule a save leaves, or why it may not. `replacing` is the start of
 * the period being edited, null for a new one; the baseline is edited by its own
 * start date, and stays first.
 */
function planSave(schedule: ClubTaxSchedule, period: ClubTaxPeriod, replacing: CalendarDate | null): Plan {
  const replacedIndex = replacing === null ? -1 : schedule.findIndex((existing) => existing.effectiveFrom === replacing);
  if (replacing !== null && replacedIndex < 0) return { refusal: { refused: "not-found" } };
  const replaced = replacedIndex < 0 ? null : schedule[replacedIndex]!;
  const others = schedule.filter((_, index) => index !== replacedIndex);
  if (others.some((existing) => existing.effectiveFrom === period.effectiveFrom)) return { refusal: { refused: "date-taken" } };

  const next = [...others, period].sort((a, b) => compareCalendarDates(a.effectiveFrom, b.effectiveFrom));
  // The baseline is the first row, and the only one the "default" id holds.
  if ((replacedIndex === 0) !== (next[0] === period)) return { refusal: { refused: "out-of-order" } };

  const preceding = next[next.indexOf(period) - 1];
  const nothingNew = replaced
    ? samePeriodValues(replaced, period) && replaced.effectiveFrom === period.effectiveFrom
    : preceding !== undefined && samePeriodValues(preceding, period);
  if (nothingNew) return { refusal: { refused: "unchanged" } };
  return { next, replaced, ranges: clubTaxChangedRanges(schedule, next) };
}

function planDelete(schedule: ClubTaxSchedule, effectiveFrom: CalendarDate): Plan {
  const index = schedule.findIndex((existing) => existing.effectiveFrom === effectiveFrom);
  if (index < 0) return { refusal: { refused: "not-found" } };
  if (index === 0) return { refusal: { refused: "baseline" } };
  const next = schedule.filter((_, other) => other !== index);
  return { next, replaced: schedule[index]!, ranges: clubTaxChangedRanges(schedule, next) };
}

/**
 * The date rule, re-checked inside the transaction after any Xero read: a
 * change that covers today or later must start tomorrow, and one starting
 * earlier must also end by today. A save checked at 23:59 must not commit a
 * change that started at midnight, which charges made in between were posted
 * without.
 */
function dateRefusal(ranges: readonly ClubTaxChangedRange[], zone: ClubTimeZone): ClubTaxWriteRefusal | null {
  const earliest = earliestChangeDateIn(zone);
  const today = addCalendarDays(earliest, -1);
  const coversToday = ranges.some((range) =>
    compareCalendarDates(range.from, today) <= 0 && (range.until === null || compareCalendarDates(range.until, today) > 0));
  return coversToday ? { refused: "not-future", earliest } : null;
}

/** The outbox queue types whose documents anchor on their own operation (`xero-tax-anchors.ts`, `kind: "xero-operation"`). */
const OPERATION_ANCHORED_QUEUE_TYPES = [XERO_OUTBOX_ENTRANCE_FEE_TYPE, XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE] as const;

/**
 * The charges whose anchor falls in a past range (`xero-tax-anchors.ts`): a
 * booking by its own or its organiser's moment, and a subscription by its
 * charge rows' and its own `createdAt`, the two anchors its documents take;
 * and a document with no charge row (the entrance fee, an account-credit
 * grant) by its queued Xero operation's `createdAt`, a retry of which renders
 * under that anchor. A club that never ran Xero has no such operations. A
 * Stripe fee already posted as input GST counts on the fee's own club date
 * (`countStripeFeeInputGstDatedBetween`), so a January fee on a December
 * booking still blocks un-registering January.
 */
async function anchoredChargeRefusal(
  tx: Prisma.TransactionClient,
  ranges: readonly ClubTaxChangedRange[],
  zone: ClubTimeZone,
): Promise<ClubTaxWriteRefusal | null> {
  const today = clubToday(zone);
  for (const range of ranges) {
    // Every range is closed by now (the date rule ran first); a future one has nothing anchored in it yet.
    if (range.until === null || compareCalendarDates(range.from, today) > 0) continue;
    const from = startOfClubDay(range.from, zone);
    const until = startOfClubDay(range.until, zone);
    const createdAt = { gte: from, lt: until };
    // One after another: an interactive transaction runs one query at a time.
    const bookings = await countBookingsAnchoredBetween(tx, from, until);
    const charges = await tx.membershipSubscriptionCharge.count({ where: { createdAt } });
    const subscriptions = await tx.memberSubscription.count({ where: { createdAt } });
    const xeroOperations = await tx.xeroSyncOperation.count({
      where: { createdAt, queueType: { in: [...OPERATION_ANCHORED_QUEUE_TYPES] } },
    });
    // The fee's club date, not the booking's. `@db.Date` bounds, one journal read.
    const stripeFeeInputGst = (await countStripeFeeInputGstDatedBetween(
      tx,
      dateOnlyInstantOf(range.from),
      dateOnlyInstantOf(range.until),
    )) || 0;
    if (bookings + charges + subscriptions + xeroOperations + stripeFeeInputGst > 0) {
      return {
        refused: "charges-in-range",
        from: range.from,
        until: range.until,
        bookings,
        subscriptionCharges: charges,
        subscriptions,
        xeroOperations,
        stripeFeeInputGst,
      };
    }
  }
  return null;
}

/** The last registered period's code before a date, or the default: what a Xero-off save stores. */
function inheritedXeroTaxType(schedule: ClubTaxSchedule, before: CalendarDate): string {
  const earlier = schedule.filter((period) => period.gstRegistered && compareCalendarDates(period.effectiveFrom, before) < 0);
  return earlier.at(-1)?.xeroTaxType ?? DEFAULT_XERO_OUTPUT_TAX_TYPE;
}

/** What the input stores, or why it cannot: an unregistered period stores no rate, code or GST return record. */
function periodOf(
  input: ClubTaxPeriodInput,
  context: { xeroOn: boolean; schedule: ClubTaxSchedule; replacing: CalendarDate | null },
): ClubTaxPeriod | ClubTaxWriteRefusal {
  if (!input.gstRegistered) {
    return {
      gstRegistered: false,
      taxRateBasisPoints: 0,
      xeroTaxType: null,
      effectiveFrom: input.effectiveFrom,
      returnFrequency: null,
      accountingBasis: null,
    };
  }
  if (input.returnFrequency === null || input.accountingBasis === null) return { refused: "return-record-missing" };
  let xeroTaxType: string | null;
  if (context.xeroOn) {
    xeroTaxType = input.xeroTaxType?.trim() || null;
    if (xeroTaxType === null) return { refused: "xero-code-missing" };
  } else {
    const replaced = context.schedule.find((period) => period.effectiveFrom === context.replacing);
    xeroTaxType = replaced?.gstRegistered ? replaced.xeroTaxType : inheritedXeroTaxType(context.schedule, input.effectiveFrom);
  }
  return requirePeriod({
    gstRegistered: true,
    taxRateBasisPoints: requireTaxRate(input.taxRateBasisPoints),
    xeroTaxType,
    effectiveFrom: input.effectiveFrom,
    returnFrequency: input.returnFrequency,
    accountingBasis: input.accountingBasis,
  });
}

function isRefusal<T extends object>(value: T | ClubTaxWriteRefusal): value is ClubTaxWriteRefusal {
  return "refused" in value;
}

/** Whether a save must check its code against Xero: Xero on, a registered period, and a treatment change. */
function needsXeroCheck(period: ClubTaxPeriod, ranges: readonly ClubTaxChangedRange[], xeroOn: boolean): boolean {
  return xeroOn && period.gstRegistered && ranges.length > 0;
}

function auditPeriod(period: ClubTaxPeriod | null) {
  return period && {
    gstRegistered: period.gstRegistered,
    taxRateBasisPoints: period.taxRateBasisPoints,
    xeroTaxType: period.xeroTaxType,
    effectiveFrom: period.effectiveFrom,
    returnFrequency: period.returnFrequency,
    accountingBasis: period.accountingBasis,
  };
}

function storedColumns(period: ClubTaxPeriod) {
  return {
    gstRegistered: period.gstRegistered,
    taxRateBasisPoints: period.taxRateBasisPoints,
    // Explicit even when null: the column defaults to the baseline code, which the CHECK refuses on an unregistered row.
    xeroTaxType: period.xeroTaxType,
    effectiveFrom: dateOnlyInstantOf(period.effectiveFrom),
    returnFrequency: period.returnFrequency,
    accountingBasis: period.accountingBasis,
  };
}

export async function saveClubTaxPeriod({
  input,
  replacing,
  actingMemberId,
  request,
}: {
  input: ClubTaxPeriodInput;
  /** The start date of the period being edited; null to add a period. */
  replacing: CalendarDate | null;
  actingMemberId: string;
  request: Request;
}): Promise<ClubTaxWriteOutcome> {
  const [zone, flags, schedule] = await Promise.all([
    readClubTimeZoneOutsideRequest(),
    loadEffectiveModuleFlagsStrict(),
    loadClubTaxSchedule(prisma),
  ]);
  const xeroOn = flags.xeroIntegration;
  const period = periodOf(input, { xeroOn, schedule, replacing });
  if (isRefusal(period)) return period;

  // Planned once before the transaction, to refuse early and to decide whether Xero must be read.
  const draft = planSave(schedule, period, replacing);
  if ("refusal" in draft) return draft.refusal;
  const early = dateRefusal(draft.ranges, zone);
  if (early) return early;
  const xeroChecked = needsXeroCheck(period, draft.ranges, xeroOn);
  if (xeroChecked) {
    let rates;
    try {
      rates = await readXeroTaxRates({ fresh: true });
    } catch {
      return { refused: "xero-unreadable" };
    }
    const problem = xeroTaxCodeProblem(rates, period);
    if (problem) return { refused: "xero-code", message: problem };
  }

  return prisma.$transaction(
    async (tx): Promise<ClubTaxWriteOutcome> => {
      const current = await loadClubTaxSchedule(tx);
      // A Xero-off code is derived from the schedule: one that moved since is judged afresh.
      const rederived = periodOf(input, { xeroOn, schedule: current, replacing });
      if (isRefusal(rederived) || !samePeriodValues(rederived, period)) return { refused: "stale" };
      const plan = planSave(current, period, replacing);
      if ("refusal" in plan) return plan.refusal;
      const refusal = dateRefusal(plan.ranges, zone) ?? (await anchoredChargeRefusal(tx, plan.ranges, zone));
      if (refusal) return refusal;
      // The schedule moved since the Xero read was decided: the save is judged afresh.
      if (needsXeroCheck(period, plan.ranges, xeroOn) && !xeroChecked) return { refused: "stale" };

      const columns = { ...storedColumns(period), updatedByMemberId: actingMemberId };
      if (plan.next[0] === period) {
        await tx.clubTaxSettings.upsert({
          where: { id: CLUB_TAX_SETTINGS_ID },
          create: { id: CLUB_TAX_SETTINGS_ID, ...columns },
          update: columns,
        });
      } else if (plan.replaced) {
        await tx.clubTaxSettings.updateMany({
          where: { effectiveFrom: dateOnlyInstantOf(plan.replaced.effectiveFrom), id: { not: CLUB_TAX_SETTINGS_ID } },
          data: columns,
        });
      } else {
        await tx.clubTaxSettings.create({ data: { id: randomUUID(), ...columns } });
      }
      await tx.auditLog.create(
        buildStructuredAuditLogCreateArgs({
          action: "CLUB_TAX_PERIOD_SAVED",
          actor: { memberId: actingMemberId },
          entity: { type: "ClubTaxSettings", id: period.effectiveFrom },
          // Installation configuration, like CLUB_FORMAT_UPDATED.
          category: "admin",
          severity: "important",
          outcome: "success",
          summary: plan.replaced
            ? `Club tax period from ${plan.replaced.effectiveFrom} saved as from ${period.effectiveFrom}`
            : `Club tax period from ${period.effectiveFrom} added`,
          metadata: { before: auditPeriod(plan.replaced), after: auditPeriod(period), changedRanges: plan.ranges },
          request: getAuditRequestContext(request),
        }),
      );
      return { changed: true, period };
    },
    { isolationLevel: "Serializable" },
  );
}

export async function deleteClubTaxPeriod({
  effectiveFrom,
  actingMemberId,
  request,
}: {
  effectiveFrom: CalendarDate;
  actingMemberId: string;
  request: Request;
}): Promise<ClubTaxWriteOutcome> {
  const zone = await readClubTimeZoneOutsideRequest();
  const draft = planDelete(await loadClubTaxSchedule(prisma), effectiveFrom);
  if ("refusal" in draft) return draft.refusal;
  const early = dateRefusal(draft.ranges, zone);
  if (early) return early;

  return prisma.$transaction(
    async (tx): Promise<ClubTaxWriteOutcome> => {
      const plan = planDelete(await loadClubTaxSchedule(tx), effectiveFrom);
      if ("refusal" in plan) return plan.refusal;
      const refusal = dateRefusal(plan.ranges, zone) ?? (await anchoredChargeRefusal(tx, plan.ranges, zone));
      if (refusal) return refusal;
      const period = plan.replaced!;
      await tx.clubTaxSettings.deleteMany({
        where: { effectiveFrom: dateOnlyInstantOf(effectiveFrom), id: { not: CLUB_TAX_SETTINGS_ID } },
      });
      await tx.auditLog.create(
        buildStructuredAuditLogCreateArgs({
          action: "CLUB_TAX_PERIOD_DELETED",
          actor: { memberId: actingMemberId },
          entity: { type: "ClubTaxSettings", id: effectiveFrom },
          category: "admin",
          severity: "important",
          outcome: "success",
          summary: `Club tax period from ${effectiveFrom} deleted`,
          metadata: { before: auditPeriod(period), after: null, changedRanges: plan.ranges },
          request: getAuditRequestContext(request),
        }),
      );
      return { changed: true, period };
    },
    { isolationLevel: "Serializable" },
  );
}

/**
 * The officer grace deadline, in the club's civil time (#4618, INV-DATE).
 *
 * Grace days of 0 end at the stamp itself. One or more days end at the start
 * of the club day after the deadline date: first sign-in on 2 March with 14
 * days is "by 16 March", and 17 March 00:00 club time is the first gated
 * instant. Nothing here adds a fixed number of milliseconds.
 */

import {
  addCalendarDays,
  clubCalendarDateOf,
  endOfClubDayExclusive,
  formatClubLongDate,
  startOfClubDay,
} from "@/lib/club-time";
import type { CalendarDate, ClubDateFormat, ClubTimeZone } from "@/lib/club-time";

export const OFFICER_TWO_FACTOR_GRACE_MIN_DAYS = 0;
export const OFFICER_TWO_FACTOR_GRACE_MAX_DAYS = 60;
export const OFFICER_TWO_FACTOR_GRACE_DEFAULT_DAYS = 14;

export function clampOfficerTwoFactorGraceDays(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return OFFICER_TWO_FACTOR_GRACE_DEFAULT_DAYS;
  const whole = Math.trunc(parsed);
  if (whole < OFFICER_TWO_FACTOR_GRACE_MIN_DAYS) return OFFICER_TWO_FACTOR_GRACE_MIN_DAYS;
  if (whole > OFFICER_TWO_FACTOR_GRACE_MAX_DAYS) return OFFICER_TWO_FACTOR_GRACE_MAX_DAYS;
  return whole;
}

/**
 * A reset does not start another grace period. True when a reset is recorded
 * at or after the grace stamp, and that reset is not still ahead of `now`.
 * A reset of a required officer writes the stamp in the same transaction if
 * it was still null, so the two are equal and grace is closed. With no stamp
 * the rule had not reached the member when they were reset, so their first
 * grace period is still owed: not closed.
 *
 * A stamp later than `now` has not happened. The previous release wrote the
 * database's `NOW()` in Pacific/Auckland into these UTC columns, so a reset
 * just before this deploy, or on the old colour while it drains, reads 12 to
 * 13 hours ahead (standard time or daylight time). Closing grace on that
 * stamp would end it in those hours.
 */
export function officerGraceClosedByReset(input: {
  graceStartedAt: Date | null;
  factorsResetAt: Date | null;
  now: Date;
}): boolean {
  if (!(input.factorsResetAt instanceof Date)) return false;
  if (!(input.graceStartedAt instanceof Date)) return false;
  if (input.factorsResetAt.getTime() > input.now.getTime()) return false;
  return input.factorsResetAt.getTime() >= input.graceStartedAt.getTime();
}

/**
 * Where grace has to start so a reset that is still ahead of `now` does not
 * close it once the clock catches up. One millisecond after that reset, and
 * only when no stamp is stored yet: the reset then stays before grace
 * started, and the officer keeps the full period. A stamp already stored is
 * left where it is. Moving it later would open a fresh period after a reset
 * the clock has not caught, or after an old-colour reset stored ahead of a
 * stamp this release already wrote. Null when the reset is absent, no longer
 * ahead, or a stamp is already stored.
 */
export function officerGraceStartAfterAheadReset(input: {
  now: Date;
  graceStartedAt: Date | null;
  factorsResetAt: Date | null;
}): Date | null {
  if (!(input.factorsResetAt instanceof Date)) return null;
  if (input.factorsResetAt.getTime() <= input.now.getTime()) return null;
  if (input.graceStartedAt instanceof Date) return null;
  return new Date(input.factorsResetAt.getTime() + 1);
}

/** The exclusive end of grace. Days of 0 return the stamp itself. */
export function officerTwoFactorGraceEnd(input: {
  startedAt: Date;
  graceDays: number;
  zone: ClubTimeZone;
}): Date {
  const days = clampOfficerTwoFactorGraceDays(input.graceDays);
  if (days === 0) return input.startedAt;
  const startDate = clubCalendarDateOf(input.startedAt, input.zone);
  const deadline = addCalendarDays(startDate, days);
  return endOfClubDayExclusive(deadline, input.zone);
}

/**
 * The civil date the banner and the report name. Null when grace is 0: there
 * is no "by" date, because the stamp itself is already the end.
 */
export function officerGraceDeadlineDate(input: {
  startedAt: Date;
  graceDays: number;
  zone: ClubTimeZone;
}): CalendarDate | null {
  const days = clampOfficerTwoFactorGraceDays(input.graceDays);
  if (days === 0) return null;
  return addCalendarDays(clubCalendarDateOf(input.startedAt, input.zone), days);
}

/**
 * The deadline date implied by an exclusive end instant, for a banner that
 * only holds the epoch. An end that is exactly the start of a club day names
 * the previous day. Anything else (a grace-0 stamp) has no "by" date.
 */
export function officerGraceDeadlineDateFromEnd(
  graceEndsAt: Date,
  zone: ClubTimeZone,
): CalendarDate | null {
  const civil = clubCalendarDateOf(graceEndsAt, zone);
  const dayStart = startOfClubDay(civil, zone);
  if (graceEndsAt.getTime() !== dayStart.getTime()) return null;
  return addCalendarDays(civil, -1);
}

export function formatOfficerGraceDeadline(
  graceEndsAt: Date,
  zone: ClubTimeZone,
  format: ClubDateFormat,
): string | null {
  const date = officerGraceDeadlineDateFromEnd(graceEndsAt, zone);
  if (!date) return null;
  return formatClubLongDate(date, format);
}

/** Gated once `now` has reached the exclusive end. */
export function officerGraceHasEnded(now: Date, graceEndsAt: Date): boolean {
  return now.getTime() >= graceEndsAt.getTime();
}

/**
 * The officer two-factor props for the profile security card: whether the
 * rule requires this member, whether they already satisfy it, and the grace
 * deadline as a club civil date while they do not. The format is loaded only
 * when a deadline is shown; the caller passes its server loader, so this
 * module stays importable from client components.
 */
export async function officerTwoFactorCardProps(
  user: {
    officerTwoFactorRequired?: boolean;
    twoFactorSatisfiesOfficer?: boolean;
    officerTwoFactorGraceEndsAt?: number | null;
  },
  zone: ClubTimeZone,
  loadFormat: () => Promise<ClubDateFormat>,
): Promise<{
  officerRequired: boolean;
  officerSatisfied: boolean;
  officerGraceLabel: string | null;
}> {
  const officerRequired = user.officerTwoFactorRequired === true;
  const officerSatisfied = user.twoFactorSatisfiesOfficer === true;
  let officerGraceLabel: string | null = null;
  if (
    officerRequired &&
    !officerSatisfied &&
    typeof user.officerTwoFactorGraceEndsAt === "number"
  ) {
    officerGraceLabel = formatOfficerGraceDeadline(
      new Date(user.officerTwoFactorGraceEndsAt),
      zone,
      await loadFormat(),
    );
  }
  return { officerRequired, officerSatisfied, officerGraceLabel };
}

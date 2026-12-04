import { BookingStatus } from "@prisma/client";
import {
  addDays,
  addMonths,
  addWeeks,
  differenceInCalendarDays,
  endOfMonth,
  endOfWeek,
  format as formatDateFns,
  isAfter,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import {
  addUtcDays,
  allocateCentsEvenly,
  buildIsoDateRange,
  differenceInUtcDays,
  parseFinanceBookingMetricDate,
} from "@/lib/finance-booking-metric-calculations";
import {
  getGuestStayEnd,
  getGuestStayStart,
  type GuestStayRange,
} from "@/lib/booking-guest-stay-ranges";
import { formatDateOnly } from "@/lib/date-only";
import {
  formatClubDayMonth,
  formatClubLongWeekdayDate,
  formatClubMonthYear,
  formatClubShortMonthYear,
  formatClubWeekdayDayMonth,
  formatStayDate,
  requireCalendarDate,
  type CalendarDate,
  type ClubDateFormat,
} from "@/lib/club-time";
import { formatCentsPlain } from "@/lib/utils";

export type RevenueGranularity = "daily" | "weekly" | "monthly";

/**
 * The Base Reports population is deliberately positive and exhaustive. New
 * BookingStatus values do not silently become revenue merely because they are
 * not CANCELLED/BUMPED (#2368).
 *
 * Net Collected is NOT read over this population (#3372, owner decision
 * A): it is money the club has, so it uses the one Net Collected booking scope
 * beside `summarizeCollectedCash`, in which a cancelled booking counts only
 * what it kept of what was paid (`getNetCollectedPaymentParts`).
 */
export const REPORT_BOOKING_STATUSES = [
  BookingStatus.PENDING,
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PAID,
  BookingStatus.AWAITING_REVIEW,
  BookingStatus.COMPLETED,
] as const;

export type ReportBookingStatus = (typeof REPORT_BOOKING_STATUSES)[number];

export interface ReportGuestLike extends GuestStayRange {
  id: string;
  isMember: boolean;
}

export interface RevenueBookingLike {
  id: string;
  checkIn: Date;
  checkOut: Date;
  finalPriceCents: number;
  status: BookingStatus;
  guests: ReportGuestLike[];
}

export interface RevenueDataPoint {
  periodStart: string;
  periodEnd: string;
  label: string;
  tooltipLabel: string;
  revenueCents: number;
  bookingCount: number;
}

export interface BookingTrendDataPoint {
  week: string;
  total: number;
  pending: number;
  paymentPending: number;
  confirmed: number;
  paid: number;
  awaitingReview: number;
  completed: number;
}

export interface ReportGuestSummary {
  totalGuests: number;
  memberGuests: number;
  nonMemberGuests: number;
}

const MONDAY_WEEK = { weekStartsOn: 1 as const };

// test seam
export function getRevenueGranularity(rangeStart: Date, rangeEnd: Date): RevenueGranularity {
  const daySpan = differenceInCalendarDays(rangeEnd, rangeStart) + 1;
  if (daySpan <= 14) {
    return "daily";
  }
  if (daySpan <= 90) {
    return "weekly";
  }
  return "monthly";
}

export function getRevenueGranularityLabel(granularity: RevenueGranularity): string {
  if (granularity === "daily") {
    return "Day";
  }
  if (granularity === "weekly") {
    return "Week";
  }
  return "Month";
}

/**
 * Allocate the WHOLE booking price across all lodge nights, then return only
 * the inclusive selected range. The order is significant: a $1.00 three-night
 * stay is 34/33/33 cents even when the report selects only its second night.
 */
export function getBookingRevenueByNight(
  booking: Pick<RevenueBookingLike, "checkIn" | "checkOut" | "finalPriceCents">,
  rangeStart: Date,
  rangeEnd: Date,
): Array<{ date: string; revenueCents: number }> {
  const checkIn = toUtcDateOnly(booking.checkIn);
  const checkOut = toUtcDateOnly(booking.checkOut);
  const totalStayNights = differenceInUtcDays(checkIn, checkOut);
  if (totalStayNights < 1) return [];

  const allNightRevenue = allocateCentsEvenly(booking.finalPriceCents, totalStayNights);
  const selectedStart = maxDate(checkIn, toUtcDateOnly(rangeStart));
  const selectedEndExclusive = minDate(checkOut, addUtcDays(toUtcDateOnly(rangeEnd), 1));
  if (selectedStart >= selectedEndExclusive) return [];

  const offset = differenceInUtcDays(checkIn, selectedStart);
  const selectedDates = buildIsoDateRange(selectedStart, addUtcDays(selectedEndExclusive, -1));
  return selectedDates.map((date, index) => ({
    date,
    revenueCents: allNightRevenue[offset + index] ?? 0,
  }));
}

/**
 * The revenue chart's buckets, with their axis and tooltip text written in the
 * club's date format (#5258). Bucketing and keys never depend on `format`.
 */
export function buildRevenueSeries(
  bookings: RevenueBookingLike[],
  rangeStart: Date,
  rangeEnd: Date,
  format: ClubDateFormat,
): { granularity: RevenueGranularity; data: RevenueDataPoint[] } {
  const granularity = getRevenueGranularity(rangeStart, rangeEnd);
  const buckets = new Map<string, RevenueDataPoint>();
  for (const [key, period] of initializePeriods(rangeStart, rangeEnd, granularity)) {
    buckets.set(key, createBucket(period, granularity, format));
  }
  const bookingIdsByBucket = new Map<string, Set<string>>();

  for (const booking of bookings) {
    if (!isReportBookingStatus(booking.status)) continue;
    for (const night of getBookingRevenueByNight(booking, rangeStart, rangeEnd)) {
      const key = getBucketKey(parseFinanceBookingMetricDate(night.date, "night"), granularity);
      const bucket = buckets.get(key);
      if (!bucket) continue;

      bucket.revenueCents += night.revenueCents;
      const bookingIds = bookingIdsByBucket.get(key) ?? new Set<string>();
      bookingIds.add(booking.id);
      bookingIdsByBucket.set(key, bookingIds);
      bucket.bookingCount = bookingIds.size;
    }
  }

  return {
    granularity,
    data: Array.from(buckets.values()),
  };
}

/** The CSV heading of each revenue period's start as an ISO date (#5348). */
export const REVENUE_PERIOD_START_CSV_HEADING = "Period start (ISO)";

/**
 * The reports CSV's booked-revenue table: a heading row, then one row per
 * bucket. The first column is the bucket's `periodStart` as written by
 * `buildRevenueSeries` (the bucket key, a club-calendar date-only value), so
 * the file sorts and imports the same in every club date format (#5348). The
 * second is the period text in the club's format, exactly as the chart's
 * tooltip writes it.
 */
export function buildRevenueCsvRows(
  granularity: RevenueGranularity,
  data: readonly Pick<
    RevenueDataPoint,
    "periodStart" | "tooltipLabel" | "revenueCents" | "bookingCount"
  >[],
): string[][] {
  return [
    [
      REVENUE_PERIOD_START_CSV_HEADING,
      getRevenueGranularityLabel(granularity),
      "Booked Revenue",
      "Distinct Bookings",
    ],
    ...data.map((entry) => [
      entry.periodStart,
      entry.tooltipLabel,
      formatCentsPlain(entry.revenueCents),
      String(entry.bookingCount),
    ]),
  ];
}

export function buildBookingTrendSeries(
  bookings: RevenueBookingLike[],
  rangeStart: Date,
  rangeEnd: Date,
): BookingTrendDataPoint[] {
  const weeklyBuckets = initializePeriods(rangeStart, rangeEnd, "weekly");
  const rows = new Map<string, BookingTrendDataPoint>();
  const bookingIdsByBucket = new Map<string, Set<string>>();

  for (const key of weeklyBuckets.keys()) {
    rows.set(key, emptyTrendRow(key));
  }

  for (const booking of bookings) {
    if (!isReportBookingStatus(booking.status)) continue;
    const touchedBuckets = new Set(
      getBookingRevenueByNight(booking, rangeStart, rangeEnd).map((night) =>
        getBucketKey(parseFinanceBookingMetricDate(night.date, "night"), "weekly"),
      ),
    );

    for (const key of touchedBuckets) {
      const row = rows.get(key);
      if (!row) continue;
      const bookingIds = bookingIdsByBucket.get(key) ?? new Set<string>();
      bookingIds.add(booking.id);
      bookingIdsByBucket.set(key, bookingIds);
      row.total = bookingIds.size;
      row[trendStatusKey(booking.status)] += 1;
    }
  }

  return Array.from(rows.values());
}

/**
 * Count each overlapping BookingGuest row once, even on a multi-night stay.
 *
 * EVERY KEY IN HERE IS A CALENDAR DAY AND NO ZONE TOUCHES ANY OF THEM (CT-4,
 * #2870). `BookingGuest.stayStart`/`stayEnd` and `Booking.checkIn`/`checkOut`
 * are `@db.Date`, and the route hands `rangeStart`/`rangeEnd` in the same
 * encoding, so all four sides are UTC-midnight encodings of a day and not
 * moments (INV-DATE-010), and `formatDateOnly` is the whole of the decoding —
 * INV-DATE-019's first exact boundary with INV-DATE-026, which are the citation
 * for a decode where INV-DATE-010 is not (#3080).
 *
 * BOTH SIDES USED TO BE ZONE-DEPENDENT, in two DIFFERENT zones, and that is the
 * defect rather than a tidy-up. The guest keys went through
 * `formatDateOnlyForTimeZone`, which projects the value into `APP_TIME_ZONE`;
 * the range keys went through date-fns `format`, which reads the HOST's zone.
 * Both are the identity for a zone at or ahead of UTC, so New Zealand never saw
 * it. Measured for a club behind UTC: with the host at UTC and the club zone
 * `America/Denver`, the guest keys slide back a day while the range keys do not,
 * and a guest holding the last night of the window drops out of the count
 * entirely. Making only the guest half zone-free would break the mirror image —
 * a Denver HOST, where the range keys slide and the guest keys would not — so
 * both halves move together or neither does.
 */
export function summarizeOverlappingGuests(
  bookings: RevenueBookingLike[],
  rangeStart: Date,
  rangeEnd: Date,
): ReportGuestSummary {
  const selectedStartKey = formatDateOnly(toUtcDateOnly(rangeStart));
  const selectedEndExclusiveKey = formatDateOnly(
    addUtcDays(toUtcDateOnly(rangeEnd), 1),
  );
  const guests = new Map<string, ReportGuestLike>();

  for (const booking of bookings) {
    for (const guest of booking.guests) {
      const guestStartKey = formatDateOnly(getGuestStayStart(guest, booking));
      const guestEndKey = formatDateOnly(getGuestStayEnd(guest, booking));
      if (
        guestStartKey < selectedEndExclusiveKey &&
        guestEndKey > selectedStartKey
      ) {
        guests.set(guest.id, guest);
      }
    }
  }

  const rows = Array.from(guests.values());
  const memberGuests = rows.filter((guest) => guest.isMember).length;
  return {
    totalGuests: rows.length,
    memberGuests,
    nonMemberGuests: rows.length - memberGuests,
  };
}


interface BucketPeriod {
  periodStart: CalendarDate;
  periodEnd: CalendarDate;
}

function bucketPeriod(periodStart: Date, periodEnd: Date): BucketPeriod {
  return {
    periodStart: requireCalendarDate(toDateKey(periodStart)),
    periodEnd: requireCalendarDate(toDateKey(periodEnd)),
  };
}

function initializePeriods(
  rangeStart: Date,
  rangeEnd: Date,
  granularity: RevenueGranularity,
): Map<string, BucketPeriod> {
  const buckets = new Map<string, BucketPeriod>();
  const endKey = toDateKey(rangeEnd);

  if (granularity === "daily") {
    for (
      let cursor = new Date(rangeStart);
      toDateKey(cursor) <= endKey;
      cursor = addDays(cursor, 1)
    ) {
      buckets.set(toDateKey(cursor), bucketPeriod(cursor, cursor));
    }
    return buckets;
  }

  if (granularity === "weekly") {
    for (
      let cursor = startOfWeek(rangeStart, MONDAY_WEEK);
      toDateKey(cursor) <= endKey;
      cursor = addWeeks(cursor, 1)
    ) {
      const periodEnd = clampToRangeEnd(endOfWeek(cursor, MONDAY_WEEK), rangeEnd);
      buckets.set(toDateKey(cursor), bucketPeriod(cursor, periodEnd));
    }
    return buckets;
  }

  for (
    let cursor = startOfMonth(rangeStart);
    toDateKey(cursor) <= endKey;
    cursor = addMonths(cursor, 1)
  ) {
    const periodEnd = clampToRangeEnd(endOfMonth(cursor), rangeEnd);
    buckets.set(toDateKey(cursor), bucketPeriod(cursor, periodEnd));
  }

  return buckets;
}

function createBucket(
  { periodStart, periodEnd }: BucketPeriod,
  granularity: RevenueGranularity,
  format: ClubDateFormat,
): RevenueDataPoint {
  return {
    periodStart,
    periodEnd,
    label: formatBucketLabel(periodStart, granularity, format),
    tooltipLabel: formatBucketTooltip(periodStart, periodEnd, granularity, format),
    revenueCents: 0,
    bookingCount: 0,
  };
}

function formatBucketLabel(
  periodStart: CalendarDate,
  granularity: RevenueGranularity,
  format: ClubDateFormat,
): string {
  if (granularity === "daily") return formatClubWeekdayDayMonth(periodStart, format);
  if (granularity === "weekly") return `Week of ${formatClubDayMonth(periodStart, format)}`;
  return formatClubShortMonthYear(periodStart, format);
}

function formatBucketTooltip(
  periodStart: CalendarDate,
  periodEnd: CalendarDate,
  granularity: RevenueGranularity,
  format: ClubDateFormat,
): string {
  if (granularity === "daily") return formatClubLongWeekdayDate(periodStart, format);
  if (granularity === "weekly") {
    return `Week of ${formatStayDate(periodStart, format)} to ${formatStayDate(periodEnd, format)}`;
  }
  return formatClubMonthYear(periodStart, format);
}

function getBucketKey(date: Date, granularity: RevenueGranularity): string {
  if (granularity === "daily") return toDateKey(date);
  if (granularity === "weekly") return toDateKey(startOfWeek(date, MONDAY_WEEK));
  return toDateKey(startOfMonth(date));
}

function clampToRangeEnd(periodEnd: Date, rangeEnd: Date): Date {
  return isAfter(periodEnd, rangeEnd) ? rangeEnd : periodEnd;
}

function toDateKey(value: Date): string {
  return formatDateFns(value, "yyyy-MM-dd");
}

function toUtcDateOnly(value: Date): Date {
  return parseFinanceBookingMetricDate(formatDateOnly(value), "date");
}

function minDate(left: Date, right: Date): Date {
  return left <= right ? left : right;
}

function maxDate(left: Date, right: Date): Date {
  return left >= right ? left : right;
}

function emptyTrendRow(week: string): BookingTrendDataPoint {
  return {
    week,
    total: 0,
    pending: 0,
    paymentPending: 0,
    confirmed: 0,
    paid: 0,
    awaitingReview: 0,
    completed: 0,
  };
}

function trendStatusKey(status: ReportBookingStatus): Exclude<keyof BookingTrendDataPoint, "week" | "total"> {
  switch (status) {
    case BookingStatus.PENDING:
      return "pending";
    case BookingStatus.PAYMENT_PENDING:
      return "paymentPending";
    case BookingStatus.CONFIRMED:
      return "confirmed";
    case BookingStatus.PAID:
      return "paid";
    case BookingStatus.AWAITING_REVIEW:
      return "awaitingReview";
    case BookingStatus.COMPLETED:
      return "completed";
  }
}

function isReportBookingStatus(status: BookingStatus): status is ReportBookingStatus {
  return (REPORT_BOOKING_STATUSES as readonly BookingStatus[]).includes(status);
}

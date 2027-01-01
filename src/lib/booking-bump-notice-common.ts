/**
 * What every owed notice of a hold cancelled for a full lodge shares: the bump's two
 * kinds (`booking-bump-notice-owed.ts`, whose header states the rules) and a free
 * hold's two (`free-hold-full-notices.ts`, ALP-1431). Apart from both, because each
 * reads it as its module loads, and the registry may read no deliverer's export then.
 */
import { BookingEventType, BookingStatus, Prisma } from "@prisma/client";
import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { clubFormatValues } from "@/lib/club-format-server";
import { lodgeFullCreditRestoredMessage } from "@/lib/lodge-full-cancellation-figures";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { OWED_OFFICER_ALERT_MAX_AGE_MS, owedOfficerAlertSendBy } from "@/lib/owed-notice/deliver";
import { owedNoticePayloadNumber, type OwedNoticeMarker, type OwedNoticePayload } from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";

/**
 * How long a marker waits after its last attempt before the sweep tries it:
 * the attempt right after the commit goes first, and a send that threw is not
 * retried every few minutes. An officers' alert that reached nobody waits
 * `ALERT_NOBODY_ELIGIBLE_RETRY_MS` (a day) instead.
 */
export const BUMP_NOTICE_SWEEP_AFTER_MS = 60 * 60 * 1000;

/**
 * A marker older than this is cleared with an error log and nothing is sent:
 * the officers' alerts' seven days (#5433, settled by the lane), which the
 * bump's member email shares, as it has since #5407.
 */
export const BUMP_NOTICE_MAX_AGE_MS = OWED_OFFICER_ALERT_MAX_AGE_MS;

/** The member email's event key: one EmailLog row per bump, the format #5407 shipped. */
export function bumpNoticeIdempotencyKey(bookingId: string, bumpedAt: Date): string {
  return `${bookingId}:${bumpedAt.getTime()}`;
}

/** The member marker's payload: the account credit the cancel gave back, which only its transaction knows. None when there was none. */
export function creditRestoredPayload(creditRestoredCents: number): OwedNoticePayload | null {
  return creditRestoredCents > 0 ? { creditRestoredCents } : null;
}

/** The member's sentence about that credit, empty when none came back. Reads the club's format, so outside any transaction. */
export async function creditRestoredMessageOf(marker: OwedNoticeMarker): Promise<string> {
  const creditRestoredCents = owedNoticePayloadNumber(marker, "creditRestoredCents") ?? 0;
  if (creditRestoredCents <= 0) return "";
  const format = await clubFormatValues();
  return lodgeFullCreditRestoredMessage({ creditRestoredCents }, (cents) => formatCents(cents, format));
}

/** What the notices need, read again by the sweep. */
export const BUMP_NOTICE_BOOKING_SELECT = Prisma.validator<Prisma.BookingSelect>()({
  id: true,
  status: true,
  lodgeId: true,
  checkIn: true,
  checkOut: true,
  memberId: true,
  member: { select: { id: true, email: true, firstName: true, lastName: true, canLogin: true } },
  organisation: { select: { name: true, email: true } },
  guests: { select: { id: true } },
});

export type BumpNoticeBooking = Prisma.BookingGetPayload<{ select: typeof BUMP_NOTICE_BOOKING_SELECT }>;

/**
 * Booking events that mean the booking moved on after this bump: reinstated
 * and then cancelled again, or confirmed again. The bump itself writes
 * `BUMPED` only, and no event type records a reinstatement on its own. A
 * settlement marker is a `CANCELLED` event that cancels nothing, and can be
 * written on a booking already cancelled, so it is left out.
 */
const MOVED_ON_SINCE_BUMP: BookingEventType[] = [
  BookingEventType.CANCELLED,
  BookingEventType.MEMBER_PAID,
  BookingEventType.NON_MEMBER_CONFIRMED,
];

/** True to send; otherwise why the booking must not be told it was bumped. Read outside any transaction. */
async function bumpNoticeStillOwed(booking: BumpNoticeBooking, marker: OwedNoticeMarker): Promise<true | string> {
  if (booking.status !== BookingStatus.CANCELLED) return "no longer cancelled";
  const later = await prisma.bookingEvent.findFirst({
    where: {
      bookingId: marker.subjectId,
      type: { in: MOVED_ON_SINCE_BUMP },
      occurredAt: { gt: marker.eventAt },
      ...NOT_A_SETTLEMENT_MARKER_WHERE,
    },
    select: { type: true },
  });
  return later ? `recorded ${later.type} since the bump` : true;
}

/** What every bump kind shares, a cancelled free hold's included (`free-hold-full-notices.ts`): the read, the moved-on check, the wait and the cut-off. */
export const BUMP_KIND_COMMON = {
  job: "confirmPendingBookings",
  sweepAfterMs: BUMP_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  maxAgeMs: BUMP_NOTICE_MAX_AGE_MS,
  load: (marker: OwedNoticeMarker) =>
    prisma.booking.findUnique({ where: { id: marker.subjectId }, select: BUMP_NOTICE_BOOKING_SELECT }),
  stillOwed: bumpNoticeStillOwed,
  sendBy: (_booking: BumpNoticeBooking, marker: OwedNoticeMarker) => owedOfficerAlertSendBy(marker),
};

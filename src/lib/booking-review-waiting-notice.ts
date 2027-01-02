/**
 * ALP-1385 (`INV-HOST-058`): THE OFFICERS' EMAIL ABOUT A BOOKING THAT NOW WAITS FOR
 * THEM IS OWED UNTIL SENT. A hold the job stopped, or a booking its member sent in, is
 * passed over by every later run, so an email lost to a stop after the commit would
 * never be sent. The transaction that opens the review records it; the caller delivers
 * it after the commit, and the sweep (`drainOwedNotices`) sends what that missed, while
 * the booking still waits, for up to seven days.
 *
 * Locks (`INV-LOCK-001`): one insert on a primary key, under the keys the caller
 * already holds. Everything else runs after the commit and takes no advisory key.
 */
import { AdminReviewStatus, BookingStatus, type Prisma } from "@prisma/client";

import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { OWED_BOOKING_NOTICE_SELECT, owedNoticeOwnerName } from "@/lib/booking-notice-unsent-alert";
import { UNPAID_REVIEWABLE_STATUSES } from "@/lib/booking-review";
import { reviewWaitingCauseOf, type ReviewWaitingCause } from "@/lib/email-message-review-waiting";
import { sendAdminBookingReviewWaitingAlert } from "@/lib/email/booking-review-waiting";
import logger from "@/lib/logger";
import {
  deliverOwedNotice,
  OWED_OFFICER_ALERT_MAX_AGE_MS,
  owedOfficerAlertSendBy,
  type OwedNoticeDeliverer,
} from "@/lib/owed-notice/deliver";
import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import { OWED_MEMBER_NOTICE_SWEEP_AFTER_MS } from "@/lib/owed-notice/member-email";
import { owedOfficerAlertOutcome } from "@/lib/owed-notice/officer-alert";
import { recordOwedNoticesIfKeyable, type OwedNoticeMarker } from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";
import { writtenReviewReason } from "@/lib/review-reason-label";

const KIND = "booking-review-waiting-officers" satisfies OwedNoticeKind;

/**
 * Inside the transaction that opened the review, as its last write. Null only when the
 * notice cannot be keyed, which today's ids never cause; that is logged, and the
 * booking still waits in Approvals.
 */
export async function recordReviewWaitingOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  { bookingId, cause }: { bookingId: string; cause: ReviewWaitingCause },
): Promise<OwedNoticeMarker | null> {
  const markers = await recordOwedNoticesIfKeyable(
    tx,
    [{ kind: KIND, subjectId: bookingId, eventAt: new Date(), payload: { cause } }],
    { message: "A booking waiting for an officer cannot key its owed email; it waits in Approvals with none sent", context: { bookingId } },
  );
  return markers?.[0] ?? null;
}

const SELECT = {
  ...OWED_BOOKING_NOTICE_SELECT,
  adminReviewStatus: true,
  adminReviewReason: true,
  memberReviewJustification: true,
} as const satisfies Prisma.BookingSelect;
type WaitingBooking = Prisma.BookingGetPayload<{ select: typeof SELECT }>;

const readBooking = (id: string) => prisma.booking.findUnique({ where: { id }, select: SELECT });

/** Where a booking this email is about waits: a draft, a hold, one unpaid, or parked for review. */
const NOT_YET_CONFIRMED: readonly BookingStatus[] = [...UNPAID_REVIEWABLE_STATUSES, BookingStatus.AWAITING_REVIEW];

/** Null while the booking still waits; otherwise why nobody needs the email. */
function noLongerWaits(booking: WaitingBooking): string | null {
  if (booking.deletedAt) return "the booking was deleted";
  // A paid booking with its review open still waits in Approvals, but this email says nothing was charged.
  if (!NOT_YET_CONFIRMED.includes(booking.status)) return "the booking was confirmed, paid or cancelled";
  return booking.adminReviewStatus === AdminReviewStatus.PENDING ? null : "its review was decided or cleared";
}

const REVIEW_WAITING: OwedNoticeDeliverer<WaitingBooking> = {
  kind: KIND,
  job: "bookingReviewWaiting",
  audience: "officers",
  sweepAfterMs: OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  maxAgeMs: OWED_OFFICER_ALERT_MAX_AGE_MS,
  load: (marker) => readBooking(marker.subjectId),
  stillOwed: async (booking) => noLongerWaits(booking) ?? true,
  sendBy: (_booking, marker) => owedOfficerAlertSendBy(marker),
  deliver: (booking, marker, { job }) => {
    const cause = reviewWaitingCauseOf(marker.payload);
    return owedOfficerAlertOutcome("email about a booking waiting for a decision", { bookingId: booking.id, job }, () =>
      sendAdminBookingReviewWaitingAlert({
        cause,
        bookingId: booking.id,
        status: booking.status,
        memberName: owedNoticeOwnerName(booking).trim(),
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        guestCount: booking.guests.length,
        reviewReason: booking.adminReviewReason ?? "",
        memberReason: writtenReviewReason(booking.memberReviewJustification),
      }),
    );
  },
};

/** The kind, as the registry lists it. */
export const REVIEW_WAITING_NOTICE_DELIVERERS: readonly OwedNoticeDeliverer<WaitingBooking>[] = [REVIEW_WAITING];

/** After the commit. Never throws: what it could not send stays owed for the sweep. */
export async function deliverReviewWaitingNotice(owed: OwedNoticeMarker | null): Promise<void> {
  if (!owed) return;
  try {
    const booking = await readBooking(owed.subjectId);
    if (booking && !noLongerWaits(booking)) await deliverOwedNotice(REVIEW_WAITING, owed, booking);
  } catch (err) {
    logger.error({ err, bookingId: owed.subjectId }, "Failed to deliver the email about a booking waiting for a decision; it stays owed");
  }
}

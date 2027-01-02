/**
 * #5433 (IB): A CANCELLATION THE MEMBER DID NOT ASK FOR OWES ITS OWNER AN EMAIL
 * SAYING WHAT CAME BACK.
 *
 * The Internet Banking hold-expiry job cancels a booking nobody paid for, gives
 * back any account credit it used, and then sends `booking-cancelled`. A rerun
 * finds the hold released and never reaches the email again. So the release
 * records it as owed IN ITS OWN TRANSACTION (`recordCancelledCreditNoticeOwed`),
 * as its last write; after the commit `deliverCancelledCreditNotice` claims,
 * sends and clears it, and the sweep (`drainOwedNotices`) sends what that
 * attempt never did. The claim, the clear and the sweep are the mechanism's
 * (`owed-notice/deliver.ts`).
 *
 * One member kind, for any cancellation that gives back account credit in full.
 * It follows the hold-ended cancellations' (`hold-ended-cancellation-notices.ts`),
 * whose "moved on" and member cut-off it shares:
 * - the email carries the event key `<bookingId>:<cancelledAtMs>`, so one cancel
 *   has one `EmailLog` row and the member can never be sent it twice. "No
 *   emails" withholds it, which counts as told. Where it did not reach the owner
 *   (it failed for good, bounced, or there is no address that can be emailed:
 *   owner decision D9), or passed the end of the check-out day or seven days
 *   (D10), the officers get "Booking email not sent" once;
 * - the payload holds what the cancel's transaction gave back, in cents, which
 *   cannot be read again later. One this release cannot read names no figure:
 *   the email is not sent, and the officers are alerted instead;
 * - a cancellation whose marker cannot be keyed (unreachable with today's ids)
 *   records none, and the email is sent once, unkeyed, as before #5433.
 *
 * Locks (`INV-LOCK-001`): the marker is one insert on a primary key, under the
 * locks the cancel already holds, with no read, provider call or settings query
 * (`INV-INT-003`). Everything else runs after the commit on the base client and
 * takes no advisory key.
 */
import type { Prisma } from "@prisma/client";

import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { alertOfficersBookingNoticeUnsent, OWED_BOOKING_NOTICE_SELECT, type OwedBookingNotice } from "@/lib/booking-notice-unsent-alert";
import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import type { ClubTimeZone } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { sendBookingCancelledEmail } from "@/lib/email";
import { durableEmailLogId } from "@/lib/email/attempt-log";
import { BOOKING_CANCELLED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import { holdEndedMemberSendBy, holdEndedMovedOn } from "@/lib/hold-ended-cancellation-notices";
import logger from "@/lib/logger";
import { deliverOwedNotice, type OwedNoticeDeliverer, type OwedNoticeOutcome, type OwedNoticeRun } from "@/lib/owed-notice/deliver";
import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import {
  OWED_MEMBER_NOTICE_MAX_AGE_MS,
  OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  owedMemberEmailOutcome,
  owedMemberEmailPastCutoff,
  type OwedMemberEmail,
} from "@/lib/owed-notice/member-email";
import {
  owedNoticeEventKey,
  owedNoticeMarker,
  owedNoticePayloadNumber,
  recordOwedNoticesIfKeyable,
  type OwedNoticeInput,
  type OwedNoticeMarker,
} from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";

const KIND = "cancelled-credit-member" satisfies OwedNoticeKind;

/** What the cancel gave back, in cents: money returned as account credit, and applied credit restored in full. */
export type CancelledCreditFigures = { refundCents: number; creditRestoredCents: number };

/**
 * One cancel's notice: the booking, what came back, the instant that keys and
 * stamps it, and whether it was recorded as owed (false only for an input that
 * could not be keyed, which is then sent once, unkeyed, with no marker).
 */
export type OwedCancelledCreditNotice = { bookingId: string; figures: CancelledCreditFigures; cancelledAt: Date; recorded: boolean };

const noticeInput = ({ bookingId, figures, cancelledAt }: OwedCancelledCreditNotice): OwedNoticeInput => ({
  kind: KIND,
  subjectId: bookingId,
  eventAt: cancelledAt,
  payload: { refundCents: figures.refundCents, creditRestoredCents: figures.creditRestoredCents },
});

/**
 * Inside the cancel's transaction, as its last write, under the locks it already
 * holds: record the notice as owed, and return the descriptor the delivery
 * claims with (`INV-SSOT-002`). An input that cannot be keyed is an error log and
 * nothing written, never a rollback.
 */
export async function recordCancelledCreditNoticeOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  cancellation: { bookingId: string; figures: CancelledCreditFigures },
): Promise<OwedCancelledCreditNotice> {
  const owed: OwedCancelledCreditNotice = { ...cancellation, cancelledAt: new Date(), recorded: false };
  const markers = await recordOwedNoticesIfKeyable(tx, [noticeInput(owed)], {
    message: "A cancelled booking cannot key its owed notice; the cancel commits and the email is sent unkeyed, as before #5433",
    context: { bookingId: owed.bookingId },
  });
  return { ...owed, recorded: markers !== null };
}

/** The payload as figures, or null when this release cannot read them. */
function figuresOf(marker: OwedNoticeMarker): CancelledCreditFigures | null {
  const refundCents = owedNoticePayloadNumber(marker, "refundCents");
  const creditRestoredCents = owedNoticePayloadNumber(marker, "creditRestoredCents");
  if (refundCents === null || creditRestoredCents === null || refundCents < 0 || creditRestoredCents < 0) return null;
  return { refundCents, creditRestoredCents };
}

/** The booking as a send needs it, and the club's format, read outside any transaction. */
interface Subject {
  booking: OwedBookingNotice;
  format: ClubFormat;
}

/** The sweep's subject: the same, plus the club's time zone the cut-off needs. */
interface SweepSubject extends Subject {
  zone: ClubTimeZone;
}

/** The email's event key: one `EmailLog` row per cancel. */
const eventKey = (marker: OwedNoticeMarker) => owedNoticeEventKey(marker.subjectId, marker.eventAt);

/** The email as the shared reading takes it, and the alert it raises. */
function memberEmail(booking: OwedBookingNotice, marker: OwedNoticeMarker, job: string): OwedMemberEmail {
  return {
    emailLogId: durableEmailLogId(BOOKING_CANCELLED_TEMPLATE, eventKey(marker)),
    label: "member's booking-cancelled email",
    log: { bookingId: marker.subjectId, key: marker.id, job },
    alertOfficers: () => alertOfficersBookingNoticeUnsent(marker, "cancelled-credit", booking),
  };
}

/** Send the email (with no key, for an unrecorded notice); true when it returned. Never throws. */
async function trySend({ booking, format }: Subject, figures: CancelledCreditFigures, idempotencyKey: string | undefined, job: string): Promise<boolean> {
  try {
    const owner = bookingOwner(booking);
    await sendBookingCancelledEmail(
      { bookingId: booking.id, recipientMemberId: owner.memberId, idempotencyKey },
      owner.member.email,
      owner.member.firstName,
      booking.checkIn,
      booking.checkOut,
      figures.refundCents,
      format,
      "credit",
      figures.creditRestoredCents,
      booking.lodgeId,
      // #3792: not the member's own cancel, so the credit came back in full.
      "in-full",
    );
    return true;
  } catch (err) {
    logger.error({ err, bookingId: booking.id, job }, "Failed to email the owner of a booking cancelled for them");
    return false;
  }
}

/** Send the email, then read what became of it. Never throws. */
async function deliver(subject: Subject, marker: OwedNoticeMarker, { idempotencyKey, job }: OwedNoticeRun & { idempotencyKey: string }): Promise<OwedNoticeOutcome> {
  const email = memberEmail(subject.booking, marker, job);
  const figures = figuresOf(marker);
  if (!figures) {
    logger.error(email.log, "A cancelled booking's owed notice names no figures this release can read; alerting the officers instead of sending a wrong one");
    return email.alertOfficers();
  }
  if (!(await trySend(subject, figures, idempotencyKey, job))) return "threw";
  return owedMemberEmailOutcome(email);
}

/** What the delivery after the commit and the sweep share. */
const DELIVERY = {
  kind: KIND,
  job: "bookingCancelledWithCredit",
  audience: "member" as const,
  sweepAfterMs: OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  idempotencyKey: eventKey,
  deliver,
};

const SWEEP: OwedNoticeDeliverer<SweepSubject> = {
  ...DELIVERY,
  maxAgeMs: OWED_MEMBER_NOTICE_MAX_AGE_MS,
  async load(marker) {
    const booking = await prisma.booking.findUnique({ where: { id: marker.subjectId }, select: OWED_BOOKING_NOTICE_SELECT });
    return booking && { booking, format: await clubFormatValues(), zone: await readClubTimeZoneOutsideRequest() };
  },
  stillOwed: async ({ booking }) => holdEndedMovedOn(booking) ?? true,
  sendBy: ({ booking, zone }) => holdEndedMemberSendBy(booking.checkOut, zone),
  pastCutoff: ({ booking }, marker, run) => owedMemberEmailPastCutoff(memberEmail(booking, marker, run.job)),
};

/** The one kind, as the registry lists it. */
export const CANCELLED_CREDIT_NOTICE_DELIVERERS: readonly OwedNoticeDeliverer<SweepSubject>[] = [SWEEP];

/**
 * After the cancel commits: deliver the notice, from the descriptor
 * `recordCancelledCreditNoticeOwed` returned inside the transaction, with the
 * booking as the transaction read it. The claim is taken on the stamp the
 * transaction wrote, so a sweep that already holds the marker wins and this
 * sends nothing. Never throws: what it could not send stays owed for the sweep.
 */
export async function deliverCancelledCreditNotice(booking: OwedBookingNotice, owed: OwedCancelledCreditNotice, format: ClubFormat, job: string): Promise<void> {
  if (!owed.recorded) {
    await trySend({ booking, format }, owed.figures, undefined, job);
    return;
  }
  await deliverOwedNotice({ ...DELIVERY, job }, owedNoticeMarker(noticeInput(owed)), { booking, format });
}

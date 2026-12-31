/**
 * ALP-1376 (`INV-PAY-193`): A BOOKING CANCELLED BECAUSE THE LODGE WAS FULL WHEN
 * ITS PAYMENT ARRIVED OWES ITS OWNER AN EMAIL, AND THE OFFICERS A NOTICE.
 *
 * A booking that holds no beds can be paid after the lodge has filled. The
 * payment's own transaction then cancels it and gives the money back: a card
 * payment in the settle every card door shares (`payment-reconciliation.ts`), a
 * bank transfer in the inbound Xero settle (`invoice-paid-effects.ts`). Whichever
 * door lands first cancels; every later one finds the booking CANCELLED. So the
 * cancel records both notices as owed IN ITS OWN TRANSACTION
 * (`recordLodgeFullNoticesOwed`), as its last write; after the commit
 * `deliverLodgeFullNotices` claims, sends and clears each, and the sweep
 * (`drainOwedNotices`) sends what that attempt never did. The claim, the clear
 * and the sweep are the mechanism's (`owed-notice/deliver.ts`).
 *
 * The kinds follow the hold-ended cancellations' (`hold-ended-cancellation-notices.ts`),
 * whose "moved on" and member cut-off they share:
 * - the member's email carries the event key `<bookingId>:<cancelledAtMs>`, so
 *   one cancel has one `EmailLog` row. "No emails" withholds it, which counts as
 *   told. Where it did not reach the owner, or passed the end of the check-out
 *   day or seven days, the officers get "Booking email not sent" once;
 * - the officers' notice lasts seven days, at least once.
 *
 * THE MONEY. The payload holds what the cancel's transaction decided, in cents.
 * A card refund is only planned there, so it is never called made: it is "on its
 * way" while Stripe has it or the retry job still owes it, read from its
 * recovery row by the booking page's own reader (`readCancelledCardRefund`) as
 * each notice is sent. Once nothing will send it (its retries are used up, it
 * failed later, or it was paid another way), all of it is "to check". An email
 * that said "on its way", failed to send, and is no longer true when the email
 * retry job reaches it is retired, not sent
 * (`lodgeFullCancelledEmailStillWanted`), and the officers are alerted instead.
 * A payload that cannot be read names no figure at all.
 *
 * Locks (`INV-LOCK-001`): the markers are one insert of two rows on primary
 * keys, under the `lock(1)` and lodge lock the cancel already holds, with no
 * read, provider call or settings query (`INV-INT-003`). Everything else runs
 * after the commit on the base client and takes no advisory key.
 */
import { Prisma } from "@prisma/client";

import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { saysCardRefundOnItsWay } from "@/lib/booking-modified-email-copy";
import { alertOfficersBookingNoticeUnsent, OWED_BOOKING_NOTICE_SELECT, owedNoticeOwnerName } from "@/lib/booking-notice-unsent-alert";
import { bookingOwner } from "@/lib/booking-owner";
import { readCancelledCardRefund } from "@/lib/cancel-card-refund-shortfall-status";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import type { ClubTimeZone } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { durableEmailLogId } from "@/lib/email/attempt-log";
import { sendAdminLodgeFullBookingCancelledAlert, sendBookingLodgeFullCancelledEmail } from "@/lib/email/lodge-full-cancelled";
import { BOOKING_LODGE_FULL_CANCELLED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import type { EmailStillWantedCheck } from "@/lib/email/retry-still-wanted";
import { holdEndedMemberSendBy, holdEndedMovedOn } from "@/lib/hold-ended-cancellation-notices";
import { LODGE_FULL_REFUND_METHODS, type LodgeFullCancellationFigures } from "@/lib/lodge-full-cancellation-figures";
import logger from "@/lib/logger";
import {
  deliverOwedNotice,
  OWED_OFFICER_ALERT_MAX_AGE_MS,
  owedOfficerAlertSendBy,
  type OwedNoticeDeliverer,
  type OwedNoticeImmediateDeliverer,
  type OwedNoticeOutcome,
  type OwedNoticeRun,
} from "@/lib/owed-notice/deliver";
import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import {
  OWED_MEMBER_NOTICE_MAX_AGE_MS,
  OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  owedMemberEmailOutcome,
  owedMemberEmailPastCutoff,
  type OwedMemberEmail,
} from "@/lib/owed-notice/member-email";
import { owedOfficerAlertOutcome } from "@/lib/owed-notice/officer-alert";
import {
  owedNoticeEventKey,
  owedNoticeMarker,
  recordOwedNoticesIfKeyable,
  type OwedNoticeInput,
  type OwedNoticeMarker,
} from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";

type Audience = "member" | "officers";

const AUDIENCES: readonly Audience[] = ["member", "officers"];
const KIND = { member: "lodge-full-cancelled-member", officers: "lodge-full-cancelled-officers" } as const satisfies Record<Audience, OwedNoticeKind>;

/** The booking as both notices need it: the shared read, and whether its owner can sign in (#2430). */
const LODGE_FULL_NOTICE_SELECT = Prisma.validator<Prisma.BookingSelect>()({
  ...OWED_BOOKING_NOTICE_SELECT,
  member: { select: { ...OWED_BOOKING_NOTICE_SELECT.member.select, canLogin: true } },
});
type LodgeFullBooking = Prisma.BookingGetPayload<{ select: typeof LODGE_FULL_NOTICE_SELECT }>;

/**
 * One cancel's notices: the booking, what goes back, the instant that keys and
 * stamps them, and whether they were recorded as owed (false only for an input
 * that could not be keyed, which is then sent once, unkeyed, with no marker).
 */
export type OwedLodgeFullNotices = { bookingId: string; figures: LodgeFullCancellationFigures; cancelledAt: Date; recorded: boolean };

const lodgeFullInput = (audience: Audience, { bookingId, figures, cancelledAt }: OwedLodgeFullNotices): OwedNoticeInput => ({
  kind: KIND[audience],
  subjectId: bookingId,
  eventAt: cancelledAt,
  payload: { ...figures },
});

/**
 * Inside the cancel's transaction, as its last write, under the locks it already
 * holds: record both notices as owed, and return the descriptor the delivery
 * claims with (`INV-SSOT-002`). An input that cannot be keyed is an error log and
 * nothing written, never a rollback: the payment has already been taken.
 */
export async function recordLodgeFullNoticesOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  cancellation: { bookingId: string; figures: LodgeFullCancellationFigures },
): Promise<OwedLodgeFullNotices> {
  const owed: OwedLodgeFullNotices = { ...cancellation, cancelledAt: new Date(), recorded: false };
  const markers = await recordOwedNoticesIfKeyable(
    tx,
    AUDIENCES.map((audience) => lodgeFullInput(audience, owed)),
    { message: "A booking cancelled because the lodge was full cannot key its owed notices; the cancel commits and they are sent unkeyed", context: { bookingId: owed.bookingId } },
  );
  return { ...owed, recorded: markers !== null };
}

/** The payload as figures. One this release cannot read names no figure and sends the reader to the club. */
function figuresOf({ payload }: OwedNoticeMarker): LodgeFullCancellationFigures {
  const fields: Prisma.JsonObject = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Prisma.JsonObject) : {};
  const method = LODGE_FULL_REFUND_METHODS.find((known) => known === fields.method);
  const [refundCents, checkCents, creditRestoredCents] = [fields.refundCents, fields.checkCents, fields.creditRestoredCents];
  const isCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (method && isCents(refundCents) && isCents(checkCents) && isCents(creditRestoredCents)) return { method, refundCents, checkCents, creditRestoredCents };
  return { method: "club_to_check", refundCents: 0, checkCents: 0, creditRestoredCents: 0 };
}

/** Whether the cancel's card refund still stands as sent or to be sent, so that "on its way" is true. */
async function isCardRefundOnItsWay(bookingId: string): Promise<boolean> {
  const { cardRefundState, cardRefundFailedLater } = await readCancelledCardRefund(bookingId);
  return (cardRefundState === "on-its-way" || cardRefundState === "settled") && !cardRefundFailedLater?.length;
}

/** The figures as they can be told now: a card refund nothing will send any more is all for the club to check. */
async function figuresNow(marker: OwedNoticeMarker): Promise<LodgeFullCancellationFigures> {
  const figures = figuresOf(marker);
  if (figures.method !== "card_pending" || figures.checkCents >= figures.refundCents) return figures;
  return (await isCardRefundOnItsWay(marker.subjectId)) ? figures : { ...figures, checkCents: figures.refundCents };
}

/** The booking as a send needs it, and the club's format, read outside any transaction. */
interface LodgeFullSubject {
  booking: LodgeFullBooking;
  format: ClubFormat;
}

/** The sweep's subject: the same, plus the club's time zone the member's cut-off needs. */
interface LodgeFullSweepSubject extends LodgeFullSubject {
  zone: ClubTimeZone;
}

const readBooking = (bookingId: string): Promise<LodgeFullBooking | null> =>
  prisma.booking.findUnique({ where: { id: bookingId }, select: LODGE_FULL_NOTICE_SELECT });

/** The member's email's event key: one `EmailLog` row per cancel. */
const memberKey = (marker: OwedNoticeMarker) => owedNoticeEventKey(marker.subjectId, marker.eventAt);

/** The member's email as the shared reading takes it, and the alert it raises. */
function memberEmail(booking: LodgeFullBooking, marker: OwedNoticeMarker, job: string): OwedMemberEmail {
  return {
    emailLogId: durableEmailLogId(BOOKING_LODGE_FULL_CANCELLED_TEMPLATE, memberKey(marker)),
    label: "member's lodge-full cancellation email",
    log: { bookingId: marker.subjectId, key: marker.id, job },
    alertOfficers: () => alertOfficersBookingNoticeUnsent(marker, "lodge-full-cancelled", booking),
  };
}

/** Send the member's email (with no key, for an unrecorded notice); true when it returned. Never throws. */
async function trySendMemberEmail({ booking, format }: LodgeFullSubject, marker: OwedNoticeMarker, idempotencyKey: string | undefined, job: string): Promise<boolean> {
  try {
    const owner = bookingOwner(booking);
    await sendBookingLodgeFullCancelledEmail({
      bookingId: booking.id,
      recipientMemberId: owner.memberId,
      email: owner.member.email,
      firstName: owner.member.firstName,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      lodgeId: booking.lodgeId,
      figures: await figuresNow(marker),
      recipientCanBookOnline: owner.member.canLogin ?? false,
      idempotencyKey,
    }, format);
    return true;
  } catch (err) {
    logger.error({ err, bookingId: booking.id, job }, "Failed to send the member's lodge-full cancellation email");
    return false;
  }
}

/** Send the member's email, then read what became of it. Never throws. */
async function deliverMember(subject: LodgeFullSubject, marker: OwedNoticeMarker, { idempotencyKey, job }: OwedNoticeRun & { idempotencyKey: string }): Promise<OwedNoticeOutcome> {
  if (!(await trySendMemberEmail(subject, marker, idempotencyKey, job))) return "threw";
  return owedMemberEmailOutcome(memberEmail(subject.booking, marker, job));
}

/** The officers' notice, from the booking as it stands. Never throws. */
function deliverOfficers({ booking, format }: LodgeFullSubject, marker: OwedNoticeMarker, { job }: OwedNoticeRun): Promise<OwedNoticeOutcome> {
  return owedOfficerAlertOutcome("notice that a booking was cancelled because the lodge was full", { bookingId: booking.id, job }, async () =>
    sendAdminLodgeFullBookingCancelledAlert({
      memberName: owedNoticeOwnerName(booking).trim(),
      bookingId: booking.id,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      guestCount: booking.guests.length,
      figures: await figuresNow(marker),
    }, format),
  );
}

const DELIVERY_COMMON = {
  job: "lodgeFullCancellation",
  sweepAfterMs: OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
};

/** What each audience's delivery after the commit and its sweep share. */
const MEMBER_DELIVERY = { ...DELIVERY_COMMON, kind: KIND.member, audience: "member" as const, idempotencyKey: memberKey, deliver: deliverMember };
const OFFICERS_DELIVERY = { ...DELIVERY_COMMON, kind: KIND.officers, audience: "officers" as const, deliver: deliverOfficers };

const SWEEP_COMMON = {
  async load(marker: OwedNoticeMarker): Promise<LodgeFullSweepSubject | null> {
    const booking = await readBooking(marker.subjectId);
    return booking && { booking, format: await clubFormatValues(), zone: await readClubTimeZoneOutsideRequest() };
  },
  stillOwed: async ({ booking }: LodgeFullSweepSubject) => holdEndedMovedOn(booking) ?? true,
};

const MEMBER_SWEEP: OwedNoticeDeliverer<LodgeFullSweepSubject> = {
  ...MEMBER_DELIVERY,
  ...SWEEP_COMMON,
  maxAgeMs: OWED_MEMBER_NOTICE_MAX_AGE_MS,
  sendBy: ({ booking, zone }) => holdEndedMemberSendBy(booking.checkOut, zone),
  pastCutoff: ({ booking }, marker, run) => owedMemberEmailPastCutoff(memberEmail(booking, marker, run.job)),
};

const OFFICERS_SWEEP: OwedNoticeDeliverer<LodgeFullSweepSubject> = {
  ...OFFICERS_DELIVERY,
  ...SWEEP_COMMON,
  maxAgeMs: OWED_OFFICER_ALERT_MAX_AGE_MS,
  sendBy: (_subject, marker) => owedOfficerAlertSendBy(marker),
};

/** The two kinds, the member's first, as the registry lists them. */
export const LODGE_FULL_NOTICE_DELIVERERS: readonly OwedNoticeDeliverer<LodgeFullSweepSubject>[] = [MEMBER_SWEEP, OFFICERS_SWEEP];

/**
 * After the cancel commits: deliver both notices, the member's first, from the
 * descriptor `recordLodgeFullNoticesOwed` returned inside the transaction. Each
 * claim is taken on the stamp the transaction wrote, so a sweep that already
 * holds a marker wins and this sends nothing. A card door calls it after its
 * refund attempt, so the wording is of a refund already asked for. Never throws:
 * what it could not send stays owed for the sweep.
 */
export async function deliverLodgeFullNotices(owed: OwedLodgeFullNotices, format: ClubFormat): Promise<void> {
  try {
    const booking = await readBooking(owed.bookingId);
    if (!booking) return;
    const subject: LodgeFullSubject = { booking, format };
    if (owed.recorded) {
      const deliver = (deliverer: OwedNoticeImmediateDeliverer<LodgeFullSubject>, audience: Audience) =>
        deliverOwedNotice(deliverer, owedNoticeMarker(lodgeFullInput(audience, owed)), subject);
      await deliver(MEMBER_DELIVERY, "member");
      await deliver(OFFICERS_DELIVERY, "officers");
      return;
    }
    const { job } = DELIVERY_COMMON;
    await trySendMemberEmail(subject, owedNoticeMarker(lodgeFullInput("member", owed)), undefined, job);
    await deliverOfficers(subject, owedNoticeMarker(lodgeFullInput("officers", owed)), { job, now: new Date() });
  } catch (err) {
    logger.error({ err, bookingId: owed.bookingId }, "Failed to read a booking cancelled because the lodge was full; its notices stay owed for a later run");
  }
}

/**
 * The email retry job's question before it replays a failed copy
 * (`email/retry-still-wanted.ts`): no, once the booking is no longer cancelled,
 * or once the copy says a card refund is on its way that nothing will send any
 * more. The retired row reads as not delivered, so the owed notice's next sweep
 * alerts the officers.
 */
export const lodgeFullCancelledEmailStillWanted: EmailStillWantedCheck = async ({ id, bookingId }) => {
  if (!bookingId) return true;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { status: true, deletedAt: true } });
  const movedOn = booking ? holdEndedMovedOn(booking) : "the booking is gone";
  if (movedOn) return movedOn;
  const copy = await prisma.emailLog.findUnique({ where: { id }, select: { htmlBody: true, bookingRetryHtmlBody: true } });
  if (![copy?.htmlBody, copy?.bookingRetryHtmlBody].some((body) => body && saysCardRefundOnItsWay(body))) return true;
  return (await isCardRefundOnItsWay(bookingId)) || "its card refund is no longer on its way";
};

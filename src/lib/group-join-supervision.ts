/**
 * The children's rule at the two doors into a group (`INV-HOST-060`, ALP-1405): a
 * member who joins from their account, and someone with no login who signs up, then
 * confirms from an emailed link. A child's night with no agreed adult sends the new
 * booking to an officer; it never refuses the family and never charges them first.
 *
 * It has no rule of its own (`INV-SSOT`): a party not saved yet is judged by
 * `assessPlannedParty`, a saved one by `judgeAtConfirm`.
 */
import { AdminReviewStatus, BookingStatus, type Prisma } from "@prisma/client";

import { judgeAtConfirm, openConfirmReview, SupervisionReasonRequiredError } from "@/lib/adult-supervision-confirm";
import { assessPlannedParty } from "@/lib/adult-supervision-party";
import { adultSupervisionQuestion, MEMBER_JOIN_QUESTION } from "@/lib/adult-supervision-question";
import type { BookingStayRange } from "@/lib/booking-guest-stay-ranges";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { deliverReviewWaitingNotice, recordReviewWaitingOwed } from "@/lib/booking-review-waiting-notice";
import { isPaidLikeBookingStatus } from "@/lib/booking-status";
import { reconcileBedAllocationsForBooking } from "@/lib/bed-allocation-lifecycle";
import { plannedSupervisionGuests } from "@/lib/booking-create-guests";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import type { ClubDateFormat } from "@/lib/club-time";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import type { GroupJoinStanding } from "@/lib/group-join-standing";
import logger from "@/lib/logger";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";
import { automaticReviewReason } from "@/lib/review-reason-label";

/** Joining with no login has no box for a reason, so the review records why there is none. */
const NO_LOGIN_REASON = automaticReviewReason(
  "this person joined a group without signing in, so they were not asked for a reason.",
);

type JoiningGuests = Parameters<typeof plannedSupervisionGuests>[0];

/** Somebody signing up with no login links nobody, so the age they typed is the only one. */
export function assessSignUpParty(
  lodgeId: string,
  guests: ReadonlyArray<Omit<JoiningGuests[number], "member">>,
  range: BookingStayRange,
) {
  return assessJoiningParty(lodgeId, guests.map((guest) => ({ ...guest, member: null })), range);
}

/** A party joining a group and not saved yet, judged at the group's lodge. */
export function assessJoiningParty(
  lodgeId: string,
  guests: JoiningGuests,
  { checkIn, checkOut }: BookingStayRange,
) {
  return assessPlannedParty(prisma, lodgeId, plannedSupervisionGuests(guests), { checkIn, checkOut });
}

/**
 * The dates to show a public sign-up before it is sent, or null to go on: no night
 * lacks an adult, or these are exactly the dates they were shown and sent back.
 */
export async function nightsToShowSignUp(
  lodgeId: string,
  { guests, adultSupervisionNights }: { guests: Parameters<typeof assessSignUpParty>[1]; adultSupervisionNights?: readonly string[] },
  range: BookingStayRange,
): Promise<string[] | null> {
  const { nights } = await assessSignUpParty(lodgeId, guests, range);
  const shown = new Set(adultSupervisionNights);
  const sentBack = nights.length === shown.size && nights.every((night) => shown.has(night));
  return nights.length === 0 || sentBack ? null : nights;
}

/** The question a member gets before they join: their own guests' names and nights. */
export function memberJoinQuestion(
  gap: Awaited<ReturnType<typeof assessJoiningParty>>,
  format: ClubDateFormat,
): SupervisionReasonRequiredError {
  return new SupervisionReasonRequiredError(adultSupervisionQuestion(gap, format, MEMBER_JOIN_QUESTION));
}

const JUDGED_BOOKING_INCLUDE = {
  guests: { include: { nights: true, member: { select: { ageTier: true } } } },
  groupBookingJoin: { select: { id: true } },
} as const satisfies Prisma.BookingInclude;

/**
 * Judge a booking a confirmed sign-up has just written, and park it for an officer
 * when a child has a night with no adult. The caller holds the lodge's key, has
 * checked the lodge has room, and has linked the booking to its join row: without
 * that the organiser's booking could be read as the other half of this one.
 */
export async function parkConfirmedJoinWithGap(
  tx: Prisma.TransactionClient,
  bookingId: string,
  format: ClubDateFormat,
): Promise<boolean> {
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: JUDGED_BOOKING_INCLUDE });
  const gap = await judgeAtConfirm(tx, booking);
  if (!gap) return false;
  await openConfirmReview(tx, booking, { gap, format, reason: NO_LOGIN_REASON });
  await tx.booking.updateMany({
    where: { id: bookingId, status: BookingStatus.PENDING },
    data: { status: BookingStatus.AWAITING_REVIEW },
  });
  return true;
}

/**
 * After a waiting join commits: place its beds and email officers. The parked status
 * holds the beds already, so placing them takes the global key here rather than inside
 * the join. Never throws: the join stands.
 */
export async function placeWaitingJoin(bookingId: string, owed: OwedNoticeMarker | null): Promise<void> {
  try {
    await reconcileBedAllocationsForBooking({ bookingId });
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to place the beds of a group join waiting for an officer");
  }
  void deliverReviewWaitingNotice(owed);
}

/**
 * A joiner's payment link, just before it offers a card payment. A joiner still on
 * hold from before this rule was asked at sign-up was never judged. With a gap the
 * review opens, officers are emailed, and this answers true: the caller refuses.
 *
 * Locks: global, then the lodge (`INV-LOCK-002`), as the hold job takes them, so the
 * two never both open it. Everything is re-read after them.
 */
export async function openJoinerReviewAtLink(
  booking: { id: string; lodgeId: string; status: BookingStatus; groupBookingJoin: { id: string } | null },
  format: ClubDateFormat,
): Promise<boolean> {
  if (booking.status !== BookingStatus.PENDING || !booking.groupBookingJoin) return false;
  const opened = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await acquireLodgeCapacityLock(tx, booking.lodgeId);
    const current = await tx.booking.findUnique({ where: { id: booking.id }, include: JUDGED_BOOKING_INCLUDE });
    // Decided, paid or cancelled meanwhile: the bed check after this re-reads it and answers.
    if (!current || current.deletedAt || current.status !== BookingStatus.PENDING || openReviewBlocksNewPayment(current)) {
      return null;
    }
    const gap = await judgeAtConfirm(tx, current);
    if (!gap) return null;
    await openConfirmReview(tx, current, { gap, format, reason: NO_LOGIN_REASON });
    return { owed: await recordReviewWaitingOwed(tx, { bookingId: current.id, cause: "group-join-link" }) };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (!opened) return false;
  void deliverReviewWaitingNotice(opened.owed);
  return true;
}

/** Where a confirmed sign-up's booking has got to, for whoever opens the link again. */
export async function readJoinStanding(bookingId: string): Promise<GroupJoinStanding> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { status: true, deletedAt: true, requiresAdminReview: true, adminReviewStatus: true, adminReviewReason: true },
  });
  if (
    !booking ||
    booking.deletedAt ||
    booking.status === BookingStatus.CANCELLED ||
    booking.status === BookingStatus.BUMPED
  ) {
    return "ended";
  }
  if (isPaidLikeBookingStatus(booking.status)) return "paid";
  // A declined review is cancelled straight after the officer's decision commits.
  if (booking.requiresAdminReview && booking.adminReviewStatus === AdminReviewStatus.REJECTED) return "ended";
  return booking.status === BookingStatus.AWAITING_REVIEW || openReviewBlocksNewPayment(booking) ? "waiting" : "payable";
}

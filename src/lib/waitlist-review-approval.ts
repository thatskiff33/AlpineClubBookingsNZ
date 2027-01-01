import { type Booking, BookingStatus, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { ApiError } from "@/lib/api-error";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import { isHoldPaidNow } from "@/lib/booking-payment-flow";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import type { ClubFormat } from "@/lib/club-format";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { clubTimeZone } from "@/lib/club-time/server";
import { formatDateOnly } from "@/lib/date-only";
import logger from "@/lib/logger";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { approvalRefusal as refusal, BOOKING_CHANGED_MESSAGE as CHANGED, isInvoicedOrPaid, queueBookedStayInvoice, settleReleasedStay } from "@/lib/released-stay-settle";
import { chargeNightsLeftAtAcceptedPrice, type WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import { FORCE_CONFIRM_INCLUDE, sendForceConfirmedEmail } from "@/lib/waitlist-force-confirm";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";
import { waitlistApprovedStayNote } from "@/lib/waitlist-nights-passed-wording";
import { guestNames, removedGuestsAuditField } from "@/lib/waitlist-offer-checks";

/** A refusal as the officer's 409, an edit guard's own included, or null when `err` is something else. */
export function waitlistApprovalRefused(err: unknown): NextResponse | null {
  return err instanceof ApiError && err.status === 409 ? NextResponse.json({ error: err.message }, { status: 409 }) : null;
}

type HeldBooking = Pick<Booking, "status" | "waitlistRequestedCheckIn" | "requiresAdminReview" | "adminReviewStatus">;

/**
 * Whether approving `booking` releases a stay that came from the waitlist, read
 * before the claim changes it. `waitlistRequestedCheckIn` is what says so. Its
 * review keeps it unpaid whether it is parked or, because someone left a full
 * lodge, still has its old status and no beds (`INV-MOD-013`).
 */
function heldFromWaitlist(booking: HeldBooking): boolean {
  return Boolean(booking.waitlistRequestedCheckIn) &&
    (booking.status === BookingStatus.AWAITING_REVIEW || openReviewBlocksNewPayment(booking));
}

type ApprovableBooking = HeldBooking & Pick<Booking, "hasNonMembers" | "organiserSettled">;

/**
 * Whether approving the review may book `booking`, not held from the waitlist, at $0:
 * it is parked for review, or its review opened and left it waiting for a payment
 * (ALP-1407), or on a hold its owner pays for now (ALP-1431). In those last two a place
 * its group's organiser pays for is not the joiner's to settle. Never a DRAFT: its
 * member can confirm that.
 */
function approvalMayBook(booking: ApprovableBooking): boolean {
  return booking.status === BookingStatus.AWAITING_REVIEW ||
    (booking.status === BookingStatus.PAYMENT_PENDING && !booking.organiserSettled) ||
    isHoldPaidNow(booking);
}

/** What the approval needs, read before its transaction opens (`INV-LOCK-004`). Null when approving the booking only records the decision. */
export async function parkedApprovalContext(booking: ApprovableBooking, format: ClubFormat) {
  if (!approvalMayBook(booking) && !heldFromWaitlist(booking)) return null;
  return { format, zone: await clubTimeZone(), journal: await resolveBookingMoneyPostingContext() };
}
type ParkedApprovalContext = NonNullable<Awaited<ReturnType<typeof parkedApprovalContext>>>;

type ParkedApproval = [
  tx: Prisma.TransactionClient,
  /** The row as it was before the claim. */
  current: WaitlistApprovalBooking,
  /** Its status after the claim: what it was released to, or its own if it was never parked. */
  releasedTo: BookingStatus,
  context: ParkedApprovalContext | null,
  officerId: string,
];

/**
 * What approving a booking's review does beyond releasing it: a waitlist stay,
 * parked or not, is cut to its nights left, and one with nothing to pay is
 * booked, as is any other that owes nothing (`approvalMayBook`). Null for
 * any other booking. The caller holds `lock(1)` and the lodge key, and reconciles
 * the beds next.
 */
export async function approveParkedStay(...approval: ParkedApproval) {
  return (await approveWaitlistStay(...approval)) ?? (await approveFreeStay(...approval));
}

/**
 * Approve a waitlist stay that was held for review for its nights left, at the
 * price the member accepted for them (`INV-CAP-044`): nights go on passing while
 * it waits, and a past night is never charged. Credit above the new price goes
 * back, and a stay with nothing left to pay is booked here. Null, and nothing
 * touched, for any other booking.
 */
async function approveWaitlistStay(
  ...[tx, current, releasedTo, context, officerId]: ParkedApproval
) {
  if (!heldFromWaitlist(current)) return null;
  if (!context) throw refusal(CHANGED);
  const { format } = context;
  const today = clubToday(context.zone);
  const stay = waitlistStayLeft(current, dateOnlyInstantOf(today));
  if (!stay) throw refusal("Every night of this stay has passed. Decline the booking instead.");
  const priceCents = stay.nightsGone
    ? await chargeNightsLeftAtAcceptedPrice(tx, current, stay, today, format)
    : current.finalPriceCents;
  if (priceCents < current.finalPriceCents && isInvoicedOrPaid(current.payment)) {
    throw refusal(
      "Nights of this stay have passed, and it already has an invoice or a payment for all of them. Nothing was changed. Decline this booking, then make a new one for the nights left.",
    );
  }

  const lifecycle = await settleReleasedStay(tx, { current, releasedTo, stay, beds: stay, priceCents, context, actorMemberId: officerId });

  const checkOut = formatDateOnly(stay.checkOut);
  const after = { checkIn: formatDateOnly(stay.checkIn), checkOut, priceCents };
  const { refundedExcessCreditCents } = lifecycle;
  return {
    booking: { checkIn: stay.checkIn, finalPriceCents: priceCents },
    settled: lifecycle.zeroDollarAutoPaid,
    supersededPrimaryPaymentIntents: lifecycle.supersededPrimaryPaymentIntents,
    /** What the officer is told. A count only: names stay in the audit record. */
    answer: {
      ...after,
      removedGuestCount: stay.departed.length,
      booked: lifecycle.zeroDollarAutoPaid,
      creditReturnedCents: refundedExcessCreditCents,
    },
    /** What the approval email tells the member came off, or null. */
    memberNote: waitlistApprovedStayNote({
      requestedCheckIn: current.checkIn, checkIn: stay.checkIn, checkOut: stay.checkOut, today,
      priceCents, removedGuestCount: stay.departed.length,
    }, format),
    audit: {
      before: { checkIn: formatDateOnly(current.checkIn), checkOut, priceCents: current.finalPriceCents },
      after,
      ...(refundedExcessCreditCents > 0 && { refundedExcessCreditCents }),
      ...removedGuestsAuditField(guestNames(stay.departed)),
    },
  };
}

/**
 * Book a stay that did not come from the waitlist once its review is approved, when it
 * owes nothing (ALP-1324, `INV-MOD-065`): a free direct booking, which skipped its $0
 * settle to wait; a finished free waitlist stay confirmed by hand; or a booking whose
 * review opened without parking it (`approvalMayBook`). Without this it is left
 * waiting for a payment no door can take. A card payment never finished is no bar
 * (ALP-1406): the settle writes it off. The stay keeps every night and its price. Null,
 * and nothing touched, for any other booking, for one already invoiced or paid, and for
 * one that belongs to a booking request, which is settled on the request's own terms.
 */
async function approveFreeStay(
  ...[tx, current, releasedTo, context, officerId]: ParkedApproval
) {
  if (!approvalMayBook(current) || heldFromWaitlist(current)) return null;
  if (isInvoicedOrPaid(current.payment) || current.originBookingRequest || current.heldForBookingRequest) return null;
  if ((await readBookingAmountOwed(current, tx)).dueCents > 0) return null;
  if (!context) throw refusal(CHANGED);

  const priceCents = current.finalPriceCents;
  // Beds are asked for on the nights still to come, so a finished stay needs none.
  const beds = waitlistStayLeft(current, dateOnlyInstantOf(clubToday(context.zone)));
  const lifecycle = await settleReleasedStay(tx, { current, releasedTo, stay: current, beds, priceCents, context, actorMemberId: officerId });

  const { refundedExcessCreditCents } = lifecycle;
  return {
    booking: { checkIn: current.checkIn, finalPriceCents: priceCents },
    settled: lifecycle.zeroDollarAutoPaid,
    supersededPrimaryPaymentIntents: lifecycle.supersededPrimaryPaymentIntents,
    answer: {
      checkIn: formatDateOnly(current.checkIn),
      checkOut: formatDateOnly(current.checkOut),
      priceCents,
      removedGuestCount: 0,
      booked: lifecycle.zeroDollarAutoPaid,
      creditReturnedCents: refundedExcessCreditCents,
    },
    memberNote: null,
    audit: {
      booked: lifecycle.zeroDollarAutoPaid,
      ...(refundedExcessCreditCents > 0 && { refundedExcessCreditCents }),
    },
  };
}

/** What a stay released above sends once it has committed, as an accept does. Nothing for any other approval. */
export async function finishParkedApproval(
  bookingId: string,
  release: Awaited<ReturnType<typeof approveParkedStay>>,
  format: ClubFormat,
  notifyMember: boolean,
): Promise<void> {
  if (!release) return;
  await drainSupersededPrimaryIntents({ bookingId, supersededPrimaryPaymentIntents: release.supersededPrimaryPaymentIntents });
  if (!release.settled) return;
  await settleHostingCoverageAfterCommit({ bookingId });
  void queueBookedStayInvoice(bookingId);
  if (!notifyMember) return;
  try {
    const booked = await prisma.booking.findUnique({ where: { id: bookingId }, include: FORCE_CONFIRM_INCLUDE });
    if (booked?.status === BookingStatus.PAID) await sendForceConfirmedEmail(booked, format);
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to send confirmation after a review approval");
  }
}

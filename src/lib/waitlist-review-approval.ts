import { AdminReviewStatus, type Booking, BookingStatus, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { ApiError } from "@/lib/api-error";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import { applyLifecycleTransitions } from "@/lib/booking-modify-settlement";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { bookingHasCapacityOverride } from "@/lib/booking-status";
import { checkCapacityForGuestRanges } from "@/lib/capacity";
import type { ClubFormat } from "@/lib/club-format";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { clubTimeZone } from "@/lib/club-time/server";
import { formatDateOnly } from "@/lib/date-only";
import logger from "@/lib/logger";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { chargeNightsLeftAtAcceptedPrice, type WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import { FORCE_CONFIRM_INCLUDE, sendForceConfirmedEmail } from "@/lib/waitlist-force-confirm";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";
import { waitlistApprovedStayNote } from "@/lib/waitlist-nights-passed-wording";
import { guestNames, removedGuestsAuditField } from "@/lib/waitlist-offer-checks";
import { enqueueXeroBookingInvoiceOperation, kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";

/** Thrown when an approval is refused, so nothing it wrote commits. */
const refusal = (message: string) => new ApiError(message, 409);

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

/** What the approval needs, read before its transaction opens (`INV-LOCK-004`). Null when approving the booking only records the decision. */
export async function parkedApprovalContext(booking: HeldBooking, format: ClubFormat) {
  if (booking.status !== BookingStatus.AWAITING_REVIEW && !heldFromWaitlist(booking)) return null;
  return { format, zone: await clubTimeZone(), journal: await resolveBookingMoneyPostingContext() };
}
type ParkedApprovalContext = NonNullable<Awaited<ReturnType<typeof parkedApprovalContext>>>;

const CHANGED = "The booking changed. Reload it before approving.";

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
 * booked, as is any other parked booking that owes nothing. Null for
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

  const lifecycle = await settleReleasedStay(tx, { current, releasedTo, stay, beds: stay, priceCents, context, officerId });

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
 * Book a parked stay that did not come from the waitlist once its review is
 * approved, when it owes nothing and has no payment row (ALP-1324,
 * `INV-MOD-065`): a free direct booking, which skipped its $0 settle to wait, or
 * a finished free waitlist stay confirmed by hand. Without this it is left
 * waiting for a payment no door can take. The stay keeps every night and its
 * price. Null, and nothing touched, for any other booking, and for one that
 * belongs to a booking request, which is settled on the request's own terms.
 */
async function approveFreeStay(
  ...[tx, current, releasedTo, context, officerId]: ParkedApproval
) {
  if (current.status !== BookingStatus.AWAITING_REVIEW || heldFromWaitlist(current)) return null;
  if (current.payment || current.originBookingRequest || current.heldForBookingRequest) return null;
  if ((await readBookingAmountOwed(current, tx)).dueCents > 0) return null;
  if (!context) throw refusal(CHANGED);

  const priceCents = current.finalPriceCents;
  // Beds are asked for on the nights still to come, so a finished stay needs none.
  const beds = waitlistStayLeft(current, dateOnlyInstantOf(clubToday(context.zone)));
  const lifecycle = await settleReleasedStay(tx, { current, releasedTo, stay: current, beds, priceCents, context, officerId });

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

type StayNights = Pick<WaitlistApprovalBooking, "checkIn" | "checkOut" | "guests">;

/**
 * Settle a stay the review claim has just released, at `priceCents`: credit above
 * it goes back, and with nothing left to pay the stay is booked here, as an
 * accept and a hand confirm book one. `beds` is what booking it asks the lodge
 * for, or null for none.
 */
async function settleReleasedStay(
  tx: Prisma.TransactionClient,
  { current, releasedTo, stay, beds, priceCents, context: { format, journal }, officerId }: {
    current: WaitlistApprovalBooking;
    releasedTo: BookingStatus;
    stay: StayNights;
    beds: StayNights | null;
    priceCents: number;
    context: ParkedApprovalContext;
    officerId: string;
  },
) {
  const lifecycle = await applyLifecycleTransitions(tx, {
    // As the claim left it: an open review would keep a stay with nothing to pay from being booked (`INV-MOD-013`).
    booking: { ...current, status: releasedTo, adminReviewStatus: AdminReviewStatus.APPROVED },
    bookingId: current.id,
    newCheckIn: stay.checkIn,
    newFinalPriceCents: priceCents,
    feeRecordedByThisEditCents: 0,
    format,
    journal,
    guestsForPricing: stay.guests,
    skipBookingLifecycleRules: false,
  });
  if (lifecycle.zeroDollarAutoPaid) {
    if (beds) await refuseWithoutBeds(tx, current, beds);
    const claimed = await tx.booking.updateMany({
      where: { id: current.id, status: releasedTo },
      data: { status: BookingStatus.PAID, nonMemberHoldUntil: null },
    });
    if (claimed.count !== 1) throw refusal(CHANGED);
    await postStoredBookingConfirmationLedgerLines(tx, current.id, journal);
    await enqueueOwnHostingCoverageReevaluation(current.id, tx, { cause: "SYSTEM_CHANGE", actorMemberId: officerId });
  }
  return lifecycle;
}

/** Whether the accepted price has left the booking: on an invoice, on a bank transfer, or paid. */
function isInvoicedOrPaid(payment: WaitlistApprovalBooking["payment"]): boolean {
  return Boolean(payment) &&
    (payment!.source === "INTERNET_BANKING" || payment!.xeroInvoiceId !== null || hasCapturedPayment(payment));
}

/** Booking a stay claims its beds, and the release holds none: refuse when they have gone. */
async function refuseWithoutBeds(
  tx: Prisma.TransactionClient,
  current: WaitlistApprovalBooking,
  stay: StayNights,
): Promise<void> {
  if (bookingHasCapacityOverride(current)) return;
  const { available, nightDetails } = await checkCapacityForGuestRanges(
    current.lodgeId, stay.checkIn, stay.checkOut, stay.guests, current.id, tx,
  );
  if (!available) {
    // Freeing a bed cannot help on a night another booking holds the whole lodge.
    const [cause, remedy] = nightDetails.some((night) => night.wholeLodgeHeld)
      ? ["another booking holds the whole lodge on at least one of its nights", "Clear that hold"]
      : ["the lodge has no bed for it", "Free a bed"];
    throw refusal(
      `There is nothing left to pay, so approving books this stay now, and ${cause}. Nothing was changed. ${remedy} and approve again, or decline the booking.`,
    );
  }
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
  void enqueueXeroBookingInvoiceOperation(bookingId, { invoiceEmailDelivery: null })
    .then(async ({ queueOperationId }) => {
      if (queueOperationId) await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
    })
    .catch((err) => logger.error({ err, bookingId }, "Failed to queue Xero invoice after a review approval"));
  if (!notifyMember) return;
  try {
    const booked = await prisma.booking.findUnique({ where: { id: bookingId }, include: FORCE_CONFIRM_INCLUDE });
    if (booked?.status === BookingStatus.PAID) await sendForceConfirmedEmail(booked, format);
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to send confirmation after a review approval");
  }
}

import { AdminReviewStatus, type Booking, BookingStatus, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { ApiError } from "@/lib/api-error";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import { drainSupersededPrimaryIntents } from "@/lib/booking-modification-settlement";
import { applyLifecycleTransitions } from "@/lib/booking-modify-settlement";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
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

/**
 * Whether approving `booking` releases a stay that came from the waitlist, read
 * before the claim changes its status. `waitlistRequestedCheckIn` is what says so.
 */
function heldFromWaitlist(booking: Pick<Booking, "status" | "waitlistRequestedCheckIn">): boolean {
  return booking.status === BookingStatus.AWAITING_REVIEW && Boolean(booking.waitlistRequestedCheckIn);
}

/** What the approval needs, read before its transaction opens (`INV-LOCK-004`). Null when no waitlist stay is held. */
export async function waitlistApprovalContext(booking: Parameters<typeof heldFromWaitlist>[0], format: ClubFormat) {
  if (!heldFromWaitlist(booking)) return null;
  return { format, zone: await clubTimeZone(), journal: await resolveBookingMoneyPostingContext() };
}
type WaitlistApprovalContext = NonNullable<Awaited<ReturnType<typeof waitlistApprovalContext>>>;

/**
 * Approve a waitlist stay that was held for review for its nights left, at the
 * price the member accepted for them (`INV-CAP-044`): nights go on passing while
 * it waits, and a past night is never charged. Credit above the new price goes
 * back, and a stay with nothing left to pay is booked here. Null, and nothing
 * touched, for any other booking.
 *
 * `current` is the row as it was before the claim, `releasedTo` the status the
 * claim gave it. The caller holds `lock(1)` and the lodge key, and reconciles
 * the beds next.
 */
export async function approveWaitlistStay(
  tx: Prisma.TransactionClient,
  current: WaitlistApprovalBooking,
  releasedTo: BookingStatus,
  context: WaitlistApprovalContext | null,
  officerId: string,
) {
  if (!heldFromWaitlist(current)) return null;
  if (!context) throw refusal("The booking changed. Reload it before approving.");
  const { format, journal } = context;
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
  // Nothing left to pay, so the stay is booked now, as an accept and a hand confirm book one.
  if (lifecycle.zeroDollarAutoPaid) {
    await refuseWithoutBeds(tx, current, stay);
    const claimed = await tx.booking.updateMany({
      where: { id: current.id, status: releasedTo },
      data: { status: BookingStatus.PAID },
    });
    if (claimed.count !== 1) throw refusal("The booking changed. Reload it before approving.");
    await postStoredBookingConfirmationLedgerLines(tx, current.id, journal);
    await enqueueOwnHostingCoverageReevaluation(current.id, tx, { cause: "SYSTEM_CHANGE", actorMemberId: officerId });
  }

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

/** Whether the accepted price has left the booking: on an invoice, on a bank transfer, or paid. */
function isInvoicedOrPaid(payment: WaitlistApprovalBooking["payment"]): boolean {
  return Boolean(payment) &&
    (payment!.source === "INTERNET_BANKING" || payment!.xeroInvoiceId !== null || hasCapturedPayment(payment));
}

/** Booking a stay claims its beds, and the release holds none: refuse when they have gone. */
async function refuseWithoutBeds(
  tx: Prisma.TransactionClient,
  current: WaitlistApprovalBooking,
  stay: Pick<WaitlistApprovalBooking, "checkIn" | "checkOut" | "guests">,
): Promise<void> {
  if (bookingHasCapacityOverride(current)) return;
  const { available } = await checkCapacityForGuestRanges(
    current.lodgeId, stay.checkIn, stay.checkOut, stay.guests, current.id, tx,
  );
  if (!available) {
    throw refusal(
      "There is nothing left to pay, so approving books this stay now, and the lodge has no bed for it. Nothing was changed. Free a bed and approve again, or decline the booking.",
    );
  }
}

/** What an approved waitlist stay sends once it has committed, as an accept does. Nothing for any other approval. */
export async function finishWaitlistApproval(
  bookingId: string,
  release: Awaited<ReturnType<typeof approveWaitlistStay>>,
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
    .catch((err) => logger.error({ err, bookingId }, "Failed to queue Xero invoice after a waitlist approval"));
  if (!notifyMember) return;
  try {
    const booked = await prisma.booking.findUnique({ where: { id: bookingId }, include: FORCE_CONFIRM_INCLUDE });
    if (booked?.status === BookingStatus.PAID) await sendForceConfirmedEmail(booked, format);
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to send confirmation after a waitlist approval");
  }
}

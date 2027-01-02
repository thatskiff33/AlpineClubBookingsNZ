/**
 * The one settle step for a stay with nothing left to pay that no pay door can take
 * (`INV-MOD-065`): a review an officer approved (`waitlist-review-approval.ts`) and a
 * free booking on hold (`free-hold-settle.ts`). Apart from the approval, whose module
 * answers a route: the edit doors and the hold job need only this step.
 *
 * Locks (`INV-LOCK-001`): none of its own. The caller holds `lock(1)` and then the
 * lodge key; giving credit back takes the member's key after both.
 */
import { AdminReviewStatus, BookingStatus, type Prisma } from "@prisma/client";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { ApiError } from "@/lib/api-error";
import { postStoredBookingConfirmationLedgerLines } from "@/lib/booking-ledger-confirmation-sync";
import { applyLifecycleTransitions } from "@/lib/booking-modify-settlement";
import { isHoldPaidNow } from "@/lib/booking-payment-flow";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { checkBedsForPayment } from "@/lib/payment-bed-check";
import type { WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import { enqueueXeroBookingInvoiceOperation, kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";

/** Thrown when an approval is refused, so nothing it wrote commits. */
export const approvalRefusal = (message: string) => new ApiError(message, 409);

export const BOOKING_CHANGED_MESSAGE = "The booking changed. Reload it before approving.";

type StayNights = Pick<WaitlistApprovalBooking, "checkIn" | "checkOut" | "guests">;

/**
 * Settle a stay that waits for nobody any more, at `priceCents`: credit above it goes
 * back, and with nothing left to pay the stay is booked here, as an accept and a hand
 * confirm book one. `releasedTo` is the status its row has now. `beds` is what booking
 * it asks the lodge for, or null for none (or when the caller has asked).
 */
export async function settleReleasedStay(
  tx: Prisma.TransactionClient,
  { current, releasedTo, stay, beds, priceCents, context: { format, journal }, actorMemberId }: {
    current: WaitlistApprovalBooking;
    releasedTo: BookingStatus;
    stay: StayNights;
    beds: StayNights | null;
    priceCents: number;
    context: { format: ClubFormat; journal: BookingJournalContext };
    /** Who caused it: the officer or the editor, or null for the hold job. */
    actorMemberId: string | null;
  },
) {
  // A hold its owner pays for now owes its price as PAYMENT_PENDING does, so it settles at $0 as that does.
  const status = isHoldPaidNow({ ...current, status: releasedTo }) ? BookingStatus.PAYMENT_PENDING : releasedTo;
  const lifecycle = await applyLifecycleTransitions(tx, {
    // As the claim left it: an open review would keep a stay with nothing to pay from being booked (`INV-MOD-013`).
    booking: { ...current, status, adminReviewStatus: AdminReviewStatus.APPROVED },
    bookingId: current.id,
    newCheckIn: stay.checkIn,
    newFinalPriceCents: priceCents,
    feeRecordedByThisEditCents: 0,
    format,
    journal,
    guestsForPricing: stay.guests,
    skipBookingLifecycleRules: false,
    booksUnpaidStay: true,
  });
  if (lifecycle.zeroDollarAutoPaid) {
    if (beds) await refuseWithoutBeds(tx, { ...current, status: releasedTo }, beds);
    const claimed = await tx.booking.updateMany({
      where: { id: current.id, status: releasedTo },
      data: { status: BookingStatus.PAID, nonMemberHoldUntil: null },
    });
    if (claimed.count !== 1) throw approvalRefusal(BOOKING_CHANGED_MESSAGE);
    await postStoredBookingConfirmationLedgerLines(tx, current.id, journal);
    await enqueueOwnHostingCoverageReevaluation(current.id, tx, {
      cause: "SYSTEM_CHANGE",
      ...(actorMemberId ? { actorMemberId } : {}),
    });
  }
  return lifecycle;
}

/** Whether the accepted price has left the booking: on an invoice, on a bank transfer, or paid. */
export function isInvoicedOrPaid(payment: WaitlistApprovalBooking["payment"]): boolean {
  return Boolean(payment) &&
    (payment!.source === "INTERNET_BANKING" || payment!.xeroInvoiceId !== null || hasCapturedPayment(payment));
}

/** Whether a $0 stay is not the approval's or the hold job's to book: a booking request's own, or `isInvoicedOrPaid`. */
export function settledElsewhere(current: Pick<WaitlistApprovalBooking, "payment" | "originBookingRequest" | "heldForBookingRequest">): boolean {
  return isInvoicedOrPaid(current.payment) || Boolean(current.originBookingRequest) || Boolean(current.heldForBookingRequest);
}

/** Booking a stay claims its beds, so refuse when they have gone: the rule of every confirm, on the status it was released to. */
async function refuseWithoutBeds(
  tx: Prisma.TransactionClient,
  current: WaitlistApprovalBooking,
  stay: StayNights,
): Promise<void> {
  const asked = { ...current, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests };
  const { mayPay, nightDetails } = await checkBedsForPayment(tx, current.lodgeId, asked);
  if (!mayPay) {
    // Freeing a bed cannot help on a night another booking holds the whole lodge.
    const [cause, remedy] = nightDetails.some((night) => night.wholeLodgeHeld)
      ? ["another booking holds the whole lodge on at least one of its nights", "Clear that hold"]
      : ["the lodge has no bed for it", "Free a bed"];
    throw approvalRefusal(
      `There is nothing left to pay, so approving books this stay now, and ${cause}. Nothing was changed. ${remedy} and approve again, or decline the booking.`,
    );
  }
}

/** After the commit: the $0 Xero record every free booking gets. Nothing is owed, and no invoice is emailed. Never throws. */
export async function queueBookedStayInvoice(bookingId: string): Promise<void> {
  try {
    const { queueOperationId } = await enqueueXeroBookingInvoiceOperation(bookingId, { invoiceEmailDelivery: null });
    if (queueOperationId) await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
  } catch (err) {
    logger.error({ err, bookingId }, "Failed to queue the Xero invoice for a booking with nothing to pay");
  }
}

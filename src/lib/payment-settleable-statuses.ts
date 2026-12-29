// The booking statuses a payment may settle from, moved out of
// `payment-reconciliation.ts` to keep it under its size ceiling (ALP-1276).
import { AdminReviewStatus, BookingStatus } from "@prisma/client";

export const PAYABLE_SUCCESS_STATUS_LIST: readonly BookingStatus[] = [
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.PENDING,
  BookingStatus.DRAFT,
];

/**
 * ALP-1276 (`INV-MOD-013`): the statuses this settlement may settle from. An
 * edit can park the booking for an officer while the member is paying; a card
 * payment already taken is recorded, and the review stays open for the officer.
 * An officer's own "record as paid" keeps the shorter list, and so does a
 * booking the officer has declined. Still parked, it refuses a payment landing
 * before their cancel commits, and the webhook's retry refunds it against the
 * cancelled booking. In any other unpaid status it settles: if that cancel
 * failed, refusing would leave money taken that nothing records.
 */
export function settleableStatusesFor(
  settlement: { kind: string },
  booking: { adminReviewStatus: AdminReviewStatus | null },
): readonly BookingStatus[] {
  return settlement.kind === "stripe" && booking.adminReviewStatus !== AdminReviewStatus.REJECTED
    ? [...PAYABLE_SUCCESS_STATUS_LIST, BookingStatus.AWAITING_REVIEW]
    : PAYABLE_SUCCESS_STATUS_LIST;
}

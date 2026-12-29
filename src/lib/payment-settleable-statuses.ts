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
 * An officer's own "record as paid" keeps the shorter list. Once the officer has
 * declined, a card payment settles from none: their cancel has yet to commit, and
 * the webhook's retry meets the cancelled booking and refunds it.
 */
export function settleableStatusesFor(
  settlement: { kind: string },
  booking: { adminReviewStatus: AdminReviewStatus | null },
): readonly BookingStatus[] {
  if (settlement.kind !== "stripe") return PAYABLE_SUCCESS_STATUS_LIST;
  if (booking.adminReviewStatus === AdminReviewStatus.REJECTED) return [];
  return [...PAYABLE_SUCCESS_STATUS_LIST, BookingStatus.AWAITING_REVIEW];
}

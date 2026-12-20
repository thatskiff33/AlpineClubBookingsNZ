/**
 * The pre-persisted doors' row keys, as the shared settle builds them and the recovery runner recognises them. Split
 * from `refused-card-refund-retry.ts` (ALP-1012) so the list has one home both read.
 */
import {
  BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX,
  BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX,
  buildBookingCancellationRefundIdempotencyKey,
  buildBookingModificationRefundRecoveryIdempotencyKey,
  buildCapacityClaimFailedRefundRecoveryIdempotencyKey,
  buildDuplicateCaptureRefundRecoveryIdempotencyKey,
  buildEditFinancialReviewRefundRecoveryIdempotencyKey,
  buildLateCaptureApprovalRefundRecoveryIdempotencyKey,
  buildRefundRequestRefundRecoveryIdempotencyKey,
  CAPACITY_CLAIM_FAILED_REFUND_RECOVERY_PREFIX,
  DUPLICATE_CAPTURE_REFUND_RECOVERY_PREFIX,
  EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX,
  LATE_CAPTURE_APPROVAL_REFUND_RECOVERY_PREFIX,
  REFUND_REQUEST_REFUND_RECOVERY_PREFIX,
} from "@/lib/payment-recovery-keys";
import type { PrePersistedRefundDoor } from "@/lib/pre-persisted-refund-close";

/**
 * #5877 review M1, ALP-1006, ALP-1012 (`INV-SSOT`): EVERY PRE-PERSISTED DOOR SETTLES THROUGH
 * `settlePrePersistedCardRefundRow` - an approved appeal's, the cancellation's, a booking edit's own-card refund, the
 * edit financial review's, the duplicate capture's, the capacity race's and the treasurer-approved late capture's -
 * each with its row's key prefix and the builder of its row's key. Their close marks every slice it made, and so does
 * the runner's success on their rows (`isSettledPrePersistedDoorKey`), so whichever closes the row, its refund fills
 * its own slice and never a newer row's of the same charge and amount (`attributeRecordedRefunds`).
 *
 * The settle takes a door from this list and the ids its key is built from (`rowKeyOf`, and the booking for a door
 * keyed by booking and intent), never a key: it builds the key with the door's own `rowKey`, which spells it under the
 * door's own `prefix`. So the door the close marks for and the prefix the runner marks by cannot disagree. Typed over
 * every door (`PrePersistedRefundDoor`), so a new door cannot be added unmarked; its callers of `closeDoorRow` are
 * pinned to the settle (`pre-persisted-door-close-census.test.ts`).
 */
export const SETTLED_PRE_PERSISTED_DOORS = {
  "refund-request": { prefix: REFUND_REQUEST_REFUND_RECOVERY_PREFIX, rowKey: (refundRequestId) => buildRefundRequestRefundRecoveryIdempotencyKey(refundRequestId) },
  cancellation: { prefix: BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX, rowKey: (bookingId) => buildBookingCancellationRefundIdempotencyKey(bookingId) },
  "booking-modification": {
    prefix: BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX,
    rowKey: (bookingModificationId) => buildBookingModificationRefundRecoveryIdempotencyKey(bookingModificationId),
  },
  "edit-review": { prefix: EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX, rowKey: (taskId) => buildEditFinancialReviewRefundRecoveryIdempotencyKey(taskId) },
  "duplicate-capture": {
    prefix: DUPLICATE_CAPTURE_REFUND_RECOVERY_PREFIX,
    rowKey: (paymentIntentId, bookingId) => buildDuplicateCaptureRefundRecoveryIdempotencyKey(bookingId, paymentIntentId),
  },
  "capacity-race": {
    prefix: CAPACITY_CLAIM_FAILED_REFUND_RECOVERY_PREFIX,
    rowKey: (paymentIntentId, bookingId) => buildCapacityClaimFailedRefundRecoveryIdempotencyKey(bookingId, paymentIntentId),
  },
  "late-capture-approval": {
    prefix: LATE_CAPTURE_APPROVAL_REFUND_RECOVERY_PREFIX,
    rowKey: (paymentIntentId) => buildLateCaptureApprovalRefundRecoveryIdempotencyKey(paymentIntentId),
  },
} as const satisfies Record<PrePersistedRefundDoor, { prefix: string; rowKey: (rowKeyOf: string, bookingId: string) => string }>;

export type SettledPrePersistedDoor = keyof typeof SETTLED_PRE_PERSISTED_DOORS;

/** Is this a settled door's row (`SETTLED_PRE_PERSISTED_DOORS`)? Its made slices are all marked, and its door's close can win a race with the runner. */
export function isSettledPrePersistedDoorKey(idempotencyKey: string): boolean {
  return Object.values(SETTLED_PRE_PERSISTED_DOORS).some(({ prefix }) => idempotencyKey.startsWith(prefix));
}

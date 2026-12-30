import {
  BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX,
  REFUND_REQUEST_REFUND_RECOVERY_PREFIX,
  buildLegacyModificationRefundStripeKeyPrefix,
  buildRefundRequestRefundStripeKeyPrefix,
  isRefundRequestRefundRecoveryKey,
} from "@/lib/payment-recovery-keys";

/** #1494: a paid cancellation's card refund slices, inline and replayed by its recovery row, under one prefix. */
export function bookingCancelRefundStripeKeyPrefix(bookingId: string): string {
  return `booking_cancel_refund_${bookingId}`;
}

/**
 * #4516 (M4c, `INV-SSOT`): the Stripe key prefix a card refund row's slices are sent under, the one rule the
 * recovery runner sends by and a "Paid another way" close reads to name the reservations it closes: a superseded
 * intent's row under its own key; an appeal's (#1507) and a cancellation's (#1494) under their inline prefix,
 * rebuilt from the row; every other under the prefix it stored (#1152), or, before that column, its operation's.
 *
 * Not an organiser child's row (#3653): its executor sends the one refund under the row's own key, which is also
 * what its journal reservation is named by (M6b, `reserveGroupCardRefundAttempt`). The readers of this rule that
 * reach such a row find nothing to act on: its plan is one slice that names no real charge and is never marked
 * made (`organiserChildRefundAllocationPlan`), and its reservation stands on no `PaymentTransaction`.
 */
export function cardRefundOperationStripeKeyPrefix(operation: {
  id: string; type: string; idempotencyKey: string; bookingId: string; stripeKeyPrefix: string | null;
}): string {
  if (operation.type === "REFUND_SUPERSEDED_PAYMENT") return operation.idempotencyKey;
  if (isRefundRequestRefundRecoveryKey(operation.idempotencyKey)) {
    return buildRefundRequestRefundStripeKeyPrefix(operation.idempotencyKey.slice(REFUND_REQUEST_REFUND_RECOVERY_PREFIX.length));
  }
  if (operation.idempotencyKey.startsWith(BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX)) return bookingCancelRefundStripeKeyPrefix(operation.bookingId);
  return operation.stripeKeyPrefix ?? buildLegacyModificationRefundStripeKeyPrefix(operation.id);
}

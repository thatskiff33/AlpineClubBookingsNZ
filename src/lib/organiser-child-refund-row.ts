/**
 * AN ORGANISER CHILD'S REFUND ROW (`INV-SSOT`, `INV-PAY-114`): a
 * `PaymentRefund` out of the group's combined card payment. It has no
 * transaction of its own, and its payment's booking is organiser-settled. The
 * one definition behind the payments cron's read-back query
 * (`organiser-child-refund-read-back.ts`), the refund-failed webhook's routing
 * (`card-refund-status-sync.ts`) and the writer's re-read under its locks
 * (`recordOrganiserChildRefundStatus`): the `where` fragment for a query, the
 * predicate for a row already read. A module of its own, importing nothing at
 * run time, so all three can load it.
 */
import type { PaymentStatus, Prisma } from "@prisma/client";

export const ORGANISER_CHILD_REFUND_ROW_WHERE = {
  paymentTransactionId: null,
  payment: { booking: { organiserSettled: true } },
} satisfies Prisma.PaymentRefundWhereInput;

/** {@link ORGANISER_CHILD_REFUND_ROW_WHERE}, for a refund row and its payment's booking already read. */
export function isOrganiserChildRefundRow(
  refund: { paymentTransactionId: string | null },
  booking: { organiserSettled: boolean },
): boolean {
  return refund.paymentTransactionId === null && booking.organiserSettled;
}

/** The group settlement's status for what has gone back of its card payment, by card and by bank (`settleGroupCardPaymentStatus`). */
export function settlementStatusForRefunds(refundedCents: number, capturedCents: number): PaymentStatus {
  if (refundedCents <= 0) return "SUCCEEDED";
  return refundedCents >= capturedCents ? "REFUNDED" : "PARTIALLY_REFUNDED";
}

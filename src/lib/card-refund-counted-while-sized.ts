import { BookingEventType, BookingStatus, type Prisma } from "@prisma/client";

import { raisedForSameDebt, refundTakingFreedSlice } from "@/lib/card-refund-debt-still-paid";
import { CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, cardRefundStillOwedSource } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";

/**
 * #5535 (`INV-PAY-183`): WHETHER ANYTHING ON THE BOOKING WAS SIZED WHILE A CARD REFUND COUNTED.
 *
 * A debt refunded twice leaves the member with more than it was for, and the payment holding less. A cancellation, an
 * edit or another refund worked out in that time gives back only what was left, so it has used the second refund. If that
 * refund then fails, the debt it was made for is still paid, but the member is short all the same. How short, the app
 * cannot work back: that depends on what each of them would have given. So this says only that one happened since
 * `since`, when the app first recorded the refund, and the failure is held for an officer
 * (`card-refund-failed-later.ts`). Read under the Payment row, which everything that sizes a refund by what the payment
 * has given back takes before it reads that.
 *
 * It errs towards yes: a yes that was not needed costs an officer a look, and a wrong no loses the member money.
 */
export async function moneySizedSince(
  tx: Prisma.TransactionClient,
  { paymentId, bookingId, stripeRefundId, since }: { paymentId: string; bookingId: string; stripeRefundId: string; since: Date | null },
): Promise<boolean> {
  if (since === null) return true;
  const made = { gte: since };
  const cancellations = await tx.bookingEvent.findMany({ where: { bookingId, type: BookingEventType.CANCELLED }, select: { occurredAt: true } });
  if (cancellations.some(({ occurredAt }) => occurredAt >= since)) return true;
  // The event is best effort on some doors, so a cancelled booking with none is read as cancelled since.
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true } });
  if (booking?.status === BookingStatus.CANCELLED && cancellations.length === 0) return true;
  if ((await tx.bookingModification.count({ where: { bookingId, createdAt: made } })) > 0) return true;
  if ((await tx.manualRefundTask.count({ where: { bookingId, createdAt: made } })) > 0) return true;
  if ((await tx.memberCredit.count({ where: { sourceBookingId: bookingId, createdAt: made } })) > 0) return true;
  const rows = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId, ...CARD_REFUND_OPERATION_WHERE },
    select: { idempotencyKey: true, status: true, allocationPlan: true, createdAt: true, succeededAt: true },
  });
  const named = new Set([stripeRefundId]);
  for (const row of rows) {
    const plan = parseRefundAllocationPlan(row.allocationPlan);
    for (const id of madeRefundIdsOfPlan(plan)) named.add(id);
    for (const slice of plan ?? []) for (const id of slice.ownRefundIds ?? []) named.add(id);
    // A row raised for a failure, or that carries a debt on, sized nothing: it is an older debt.
    const olderDebt = cardRefundFailedLaterRefundId(row.idempotencyKey) !== null || cardRefundStillOwedSource(row.idempotencyKey) !== null;
    if (!olderDebt && row.createdAt >= since) return true;
    // Closed since with a slice no refund is marked on: this refund may have paid it, or what the payment had left may have
    // capped what it was closed for. An old row can carry no close time.
    const closed = !isOpenCardRefundOperationStatus(row.status) && (row.succeededAt === null || row.succeededAt >= since);
    if (closed && (plan === null || plan.some((slice) => slice.madeRefundId === undefined && slice.owedAgain === undefined))) return true;
  }
  // A refund made since that no row is marked with: a door that keeps no row, or a person, sent it.
  const refunds = await tx.paymentRefund.findMany({ where: { paymentId, createdAt: made }, select: { stripeRefundId: true, status: true } });
  return refunds.some((refund) => isRecordedRefundStatus(refund.status) && !named.has(refund.stripeRefundId));
}

/**
 * #5535: whether an open row's slice, freed of the refund that has just failed, may have been paid already. By its amount or
 * its note another refund would now pay it (`refundTakingFreedSlice`), and a debt closed on that one, or something on the
 * booking was sized, since it was recorded. Or, with none to pay it, a row was raised for the same debt when the app's own
 * refund failed first, and an officer may have paid that one by bank.
 */
export async function freedSliceMayBePaidAlready(
  tx: Prisma.TransactionClient,
  { failed, operationId, sliceIndex, replanned, raisedForThem, failure }: {
    failed: Parameters<typeof refundTakingFreedSlice>[0];
    operationId: string;
    sliceIndex: number;
    replanned: readonly RefundAllocationSlice[];
    raisedForThem: readonly string[];
    failure: { stripeRefundId: string; paymentId: string; bookingId: string; paymentTransactionId: string; amountCents: number };
  },
): Promise<boolean> {
  const takes = refundTakingFreedSlice(failed, { failedRefundId: failure.stripeRefundId, operationId, sliceIndex, replanned });
  if (takes) return moneySizedSince(tx, { paymentId: failure.paymentId, bookingId: failure.bookingId, stripeRefundId: takes.stripeRefundId, since: takes.recordedAt });
  return raisedForSameDebt(failed.recoveryOperations, raisedForThem, failure);
}

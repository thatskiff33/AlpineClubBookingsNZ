import { BookingEventType, BookingStatus, type Prisma } from "@prisma/client";

import { raisedForSameDebt, refundTakingFreedSlice } from "@/lib/card-refund-debt-still-paid";
import { tryAcquireGlobalLock } from "@/lib/global-lock-held";
import { groupCancelInProgress } from "@/lib/group-cancel-in-progress";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, type openRowsOwingMore, parseRefundAllocationPlan, stripeSecondOf } from "@/lib/open-card-refund-owed";
import { isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";

/**
 * #5535 (`INV-PAY-185`): WHETHER ANYTHING ON THE BOOKING WAS SIZED WHILE A CARD REFUND COUNTED.
 *
 * A debt refunded twice leaves the member with more than it was for, and the payment holding less. A cancellation, an
 * edit or another refund worked out in that time gives back only what was left, so it has used the second refund. If that
 * refund then fails, the debt it was made for is still paid, but the member is short all the same. How short, the app
 * cannot work back: that depends on what each of them would have given. So this says only that one happened since
 * `since`, when the app first recorded the refund, and the failure is held for an officer
 * (`card-refund-failed-later.ts`).
 *
 * Whatever sizes a refund by what the payment has given back must be seen here, or wait and then read this refund as
 * failed. A single booking's cancellation, an approved refund request and an edit's review take the Payment row, which the
 * caller holds, before they read that. An edit (`refundableCashForModification`) reads it under `lock(1)` alone and takes
 * the Payment row later or never, so this takes that key as well, without waiting: held elsewhere, one may be part way
 * through on this booking, and the answer is yes. A group's cancellation (`group-cancel.ts`) reads its bookings' payments
 * under no lock, before the transactions that act on them, so no key shows it: the answer is yes from when it marks the
 * group cancelled until it cancels this booking. One settled by bank transfer cannot matter here today, as a booking its
 * organiser paid for that way has no card charge of its own.
 *
 * Can a row read by date below be changed for less, or reopened, with no date read here moving? Asked of each: an edit
 * (`BookingModification`) is never rewritten, nor a `CANCELLED` event's time; a credit is stamped later, never re-sized; a refund's later
 * writes are its status; a card refund row put back on the queue sends the plan it has, and one with no plan is read by its
 * amount. Only a hand-back task is lowered or reopened, so tasks are read by `updatedAt`.
 *
 * `isOwedInFull` (ALP-1286): a bank payment closed the card refund it was made for, and the cents of that one are all accounted for with
 * open rows owing part of them (`shortOnceFailed`). A refund Stripe made before the app recorded this one was then sized without it, and is
 * most often another late part of the same card refund, so it is not one. Elsewhere it is: nothing shows that debt is not short.
 *
 * It errs towards yes: a yes that was not needed costs an officer a look, and a wrong no loses the member money.
 */
export async function moneySizedSince(
  tx: Prisma.TransactionClient,
  { paymentId, bookingId, stripeRefundId, since, isOwedInFull = false }: { paymentId: string; bookingId: string; stripeRefundId: string; since: Date | null; isOwedInFull?: boolean },
): Promise<boolean> {
  if (since === null || !(await tryAcquireGlobalLock(tx))) return true;
  const made = { gte: since };
  const cancellations = await tx.bookingEvent.findMany({ where: { bookingId, type: BookingEventType.CANCELLED, ...NOT_A_SETTLEMENT_MARKER_WHERE }, select: { occurredAt: true } });
  if (cancellations.some(({ occurredAt }) => occurredAt >= since)) return true;
  // The event is best effort on some doors, so a cancelled booking with none is read as cancelled since.
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true, organiserSettled: true, parentBookingId: true } });
  if (booking?.status === BookingStatus.CANCELLED && cancellations.length === 0) return true;
  // A group's cancellation claims only the bookings its organiser paid for. It can have sized this one at nothing, which it does not store.
  if (booking?.organiserSettled && (await groupCancelInProgress(tx, booking))) return true;
  if ((await tx.bookingModification.count({ where: { bookingId, createdAt: made } })) > 0) return true;
  // One raised before can be settled since, or put back on the queue, for less, on what the payment then had left. A reopen clears
  // `completedAt`, so any write to it since counts.
  if ((await tx.manualRefundTask.count({ where: { bookingId, updatedAt: made } })) > 0) return true;
  if ((await tx.memberCredit.count({ where: { sourceBookingId: bookingId, createdAt: made } })) > 0) return true;
  const rows = await tx.paymentRecoveryOperation.findMany({
    where: { paymentId, ...CARD_REFUND_OPERATION_WHERE },
    select: { idempotencyKey: true, status: true, amountCents: true, allocationPlan: true, createdAt: true, succeededAt: true },
  });
  const named = new Set([stripeRefundId]);
  for (const row of rows) {
    const plan = parseRefundAllocationPlan(row.allocationPlan);
    for (const id of madeRefundIdsOfPlan(plan)) named.add(id);
    for (const slice of plan ?? []) for (const id of slice.ownRefundIds ?? []) named.add(id);
    // A row raised for a failure, or that carries a debt on, sized nothing: it is an older debt.
    const olderDebt = isRowRaisedForAPerson(row.idempotencyKey);
    if (!olderDebt && row.createdAt >= since) return true;
    const open = isOpenCardRefundOperationStatus(row.status);
    const closedSince = !open && (row.succeededAt === null || row.succeededAt >= since);
    // Raised with no plan, it asks for what the runner finds the payment has left, and may be doing so now, or was planned for less than it owed.
    const plannedCents = plan?.reduce((cents, slice) => cents + slice.amountCents, 0) ?? 0;
    if (!olderDebt && (open || closedSince) && plannedCents < row.amountCents) return true;
    // Closed since with a slice no refund is marked on: this refund may have paid it, or what the payment had left may have
    // capped what it was closed for. An old row can carry no close time.
    if (closedSince && (plan === null || plan.some((slice) => slice.madeRefundId === undefined && slice.owedAgain === undefined))) return true;
  }
  // A refund made since that no row is marked with: a door that keeps no row, or a person, sent it.
  const refunds = await tx.paymentRefund.findMany({ where: { paymentId, createdAt: made }, select: { stripeRefundId: true, status: true, stripeCreatedAt: true } });
  const madeBefore = (madeAt: Date | null) => isOwedInFull && madeAt !== null && stripeSecondOf(madeAt) < stripeSecondOf(since);
  return refunds.some((refund) => !madeBefore(refund.stripeCreatedAt) && isRecordedRefundStatus(refund.status) && !named.has(refund.stripeRefundId));
}

/**
 * #5535: whether an open row's slice, freed of the refund that has just failed, may have been paid already.
 *
 * - `"unclear"`: by its amount or its note another refund would now pay it (`refundTakingFreedSlice`), and a debt closed on
 *   that one, or something on the booking was sized, since it was recorded. Or, with none to pay it, a row was raised for the
 *   same debt when the app's own refund failed first, and an officer may have paid that one by bank.
 * - `paidBy`: another refund now pays it, that one, and nothing has used it since. Where it had counted on another open debt
 *   until now, `owedInstead` is the rows that owe the amount in this one's place.
 * - null: nothing does, so it is owed.
 */
export async function freedSlicePaidAlready(
  tx: Prisma.TransactionClient,
  { failed, operationId, sliceIndex, replanned, raisedForThem, failure }: {
    failed: Parameters<typeof refundTakingFreedSlice>[0];
    operationId: string;
    sliceIndex: number;
    replanned: readonly RefundAllocationSlice[];
    raisedForThem: readonly string[];
    failure: { stripeRefundId: string; paymentId: string; bookingId: string; paymentTransactionId: string; amountCents: number };
  },
): Promise<{ paidBy: string; owedInstead: ReturnType<typeof openRowsOwingMore> } | "unclear" | null> {
  const takes = refundTakingFreedSlice(failed, { failedRefundId: failure.stripeRefundId, operationId, sliceIndex, replanned });
  const raisedToo = raisedForSameDebt(failed.recoveryOperations, raisedForThem, failure);
  if (takes && takes.owedInstead.length > 0) return raisedToo ? "unclear" : { paidBy: takes.stripeRefundId, owedInstead: takes.owedInstead };
  if (takes) return (await moneySizedSince(tx, { paymentId: failure.paymentId, bookingId: failure.bookingId, stripeRefundId: takes.stripeRefundId, since: takes.recordedAt })) ? "unclear" : { paidBy: takes.stripeRefundId, owedInstead: [] };
  return raisedToo ? "unclear" : null;
}

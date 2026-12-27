import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { answeredPaidNone, LIVE_DASHBOARD_ANSWERS_READ } from "@/lib/card-refund-live-answers";
import logger from "@/lib/logger";
import { CARD_REFUND_OPERATION_WHERE, isCountedCardRefund, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";

/**
 * `INV-PAY-186`: a hold is written to `lastError` before its row has failed, so a worker can stop between the two. The runner's
 * claim clears `lastError`, so a row being worked that names refunds carries a hold no claim has cleared since: another row
 * may have been sent since, because this one keeps those refunds. The stale sweep finishes it with these words while they are still true.
 *
 * They are not, and the row is tried again and decided afresh, where:
 * - no refund it names still counts, is unused by another debt and has not been answered as paying none of them; or
 * - any refund on the payment has failed since this run claimed the row: a debt that refund had paid may need the ones named here.
 * Tried again when it need not have been, it is only held again, by the same rule.
 *
 * Null for those, and for a row that names none. CALLER HOLDS THE PAYMENT ROW until it has written the row: the recorder, an
 * officer's answer and the failed-later writer take it too, so each has committed and is read here, or finds the row already failed
 * and tells of it (`tellOfHeldRows`).
 */
export async function writtenHoldStillStanding(tx: Pick<Prisma.TransactionClient, "payment">, { id, lastError, paymentId, processingStartedAt }: PaymentRecoveryOperation): Promise<string | null> {
  const named = refundsToCheckIn(lastError);
  if (named.length === 0) return null;
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      refunds: { select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true, updatedAt: true } },
      recoveryOperations: { where: CARD_REFUND_OPERATION_WHERE, select: { id: true, allocationPlan: true } },
      dashboardRefundAnswers: LIVE_DASHBOARD_ANSWERS_READ,
    },
  });
  if (!payment) return null;
  const { refunds, recoveryOperations, dashboardRefundAnswers } = payment;
  if (refunds.some((refund) => !isCountedCardRefund(refund) && processingStartedAt !== null && refund.updatedAt >= processingStartedAt)) return null;
  const spoken = new Set([
    ...recoveryOperations.filter((row) => row.id !== id).flatMap((row) => madeRefundIdsOfPlan(parseRefundAllocationPlan(row.allocationPlan))),
    ...dashboardRefundAnswers.filter(answeredPaidNone).map((answer) => answer.stripeRefundId),
  ]);
  return refunds.some((refund) => named.includes(refund.stripeRefundId) && isCountedCardRefund(refund) && !spoken.has(refund.stripeRefundId)) ? lastError : null;
}

/** The audit entry of a card refund held for an officer, by the runner or by the sweep that finishes its hold. */
export async function auditHeldCardRefund(operation: PaymentRecoveryOperation, summary: string, stripeRefundIds: readonly string[]): Promise<void> {
  // The hold has committed and the officer alert has gone. A failed audit
  // write must not abandon the rest of the recovery batch.
  await createAuditLog({
    category: "payment",
    action: "booking-payment.card-refund.resend-held",
    targetId: operation.bookingId,
    entityType: "PaymentRecoveryOperation",
    entityId: operation.id,
    severity: "important",
    outcome: "failure",
    summary,
    metadata: { stripeRefundIds: [...stripeRefundIds], paymentId: operation.paymentId },
  }).catch((auditError: unknown) => {
    logger.error({ err: auditError, operationId: operation.id }, "Failed to write the card refund re-send hold audit");
  });
}

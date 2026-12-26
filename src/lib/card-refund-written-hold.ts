import type { PaymentRecoveryOperation } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import logger from "@/lib/logger";
import { isCountedCardRefund } from "@/lib/open-card-refund-owed";
import { prisma } from "@/lib/prisma";

/**
 * `INV-PAY-186`: a hold is written to `lastError` before its row has failed, so a worker can stop between the two. The runner's
 * claim clears `lastError`, so a row being worked that names refunds carries a hold no claim has cleared since: another row
 * may have been sent since, because this one keeps those refunds. The stale sweep finishes it with these words, unless every refund it names has failed since:
 * then nothing covers the debt, and it is tried again as any other row is. Null for that, and for a row that names none.
 */
export async function writtenHoldStillStanding({ lastError, paymentId }: PaymentRecoveryOperation): Promise<string | null> {
  const named = refundsToCheckIn(lastError);
  if (named.length === 0) return null;
  const refunds = await prisma.paymentRefund.findMany({ where: { paymentId, stripeRefundId: { in: named } }, select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true } });
  return refunds.some(isCountedCardRefund) ? lastError : null;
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

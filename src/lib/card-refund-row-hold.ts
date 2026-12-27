import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";

/**
 * `INV-PAY-186`: ends this attempt held, inside the reading's own transaction and on this run's claim. The reason and the failure are one
 * write, so no other writer and no stale sweep ever meets a row half held. False: the claim was lost, and nothing was written. It goes
 * through the one route to FAILED (`INV-PAY-056`), which here emails nobody: `failPaymentRecoveryOperation` emails and audits the hold
 * once the transaction has committed.
 */
export const holdRowUnderPaymentLock = (operation: PaymentRecoveryOperation, format: ClubFormat) =>
  async (tx: Prisma.TransactionClient, message: string): Promise<boolean> => {
    // Loaded here: that module imports this one.
    const { markPaymentRecoveryOperationFailed } = await import("@/lib/payment-recovery");
    const outcome = await markPaymentRecoveryOperationFailed({
      operation,
      message,
      format,
      terminal: true,
      nextRetryAt: new Date(),
      fromStatuses: ["PROCESSING"],
      fromProcessingStartedAt: operation.processingStartedAt,
      fromAttempts: operation.attempts,
      client: tx,
      deferAlert: true,
    });
    return outcome === "failed";
  };

/** The audit entry of a card refund the runner has held for an officer. */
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

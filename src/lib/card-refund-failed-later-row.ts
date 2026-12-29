/** #4104: the row that owes a card refund Stripe failed later. Raised in the ledger writer's transaction, by `card-refund-failed-later.ts` alone. */
import { PaymentRecoveryOperationStatus, PaymentRecoveryOperationType, type Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { FailedAfterAnswer } from "@/lib/card-refund-failed-after-answer";
import { FAILED_REFUND_XERO_NOTE_MAY_STAY, failedLaterLastError, type FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import logger from "@/lib/logger";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import { refundSliceCents } from "@/lib/refund-allocation-plan";

export type Failure = { bookingId: string; stripeRefundId: string; paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; amountCents: number };

/** The row that owes a failed refund's cents, and the decision the officers are told of. */
export async function raiseFailedLaterRow(
  tx: Prisma.TransactionClient,
  { failure, outcome, ...debt }: { failure: Failure; outcome: FailedLaterCardRefundDebt["outcome"] } &
    ({ amountCents: number; madeBy: string | null } | Pick<Extract<FailedAfterAnswer, { owes: "own-row" }>, "slices">),
): Promise<FailedLaterCardRefundDebt | null> {
  const { bookingId, paymentId, paymentTransactionId, stripeRefundId } = failure;
  const allocationPlan = "slices" in debt ? debt.slices : [{ paymentTransactionId, amountCents: debt.amountCents, madeByOperationId: debt.madeBy }];
  const amountCents = refundSliceCents(allocationPlan);
  const intentId =
    failure.paymentIntentId ??
    (await tx.paymentTransaction.findUnique({ where: { id: paymentTransactionId }, select: { stripePaymentIntentId: true } }))
      ?.stripePaymentIntentId ??
    null;
  if (!intentId) {
    logger.error({ stripeRefundId, paymentTransactionId }, "A card refund that failed later names no card payment to refund again (#4104)");
    return null;
  }
  const idempotencyKey = buildCardRefundFailedLaterRecoveryKey(stripeRefundId);
  const inserted = await tx.paymentRecoveryOperation.createMany({
    data: [
      {
        type: PaymentRecoveryOperationType.REFUND_BOOKING_MODIFICATION,
        status: PaymentRecoveryOperationStatus.PENDING,
        bookingId,
        paymentId,
        paymentIntentId: intentId,
        amountCents,
        idempotencyKey,
        stripeKeyPrefix: idempotencyKey,
        // #4166, ALP-1203: each slice keeps its originating debt, rather than attributing the total to one row.
        allocationPlan: allocationPlan as unknown as Prisma.InputJsonValue,
        // Dead by the recovery module's own rule (attempts spent): never
        // claimed, and closable as paid another way. Not a FAILED write, which
        // has one route (`INV-PAY-056`).
        attempts: outcome === "raised" ? 0 : MAX_PAYMENT_RECOVERY_ATTEMPTS,
        nextRetryAt: new Date(),
        lastError: failedLaterLastError(stripeRefundId, outcome),
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count !== 1) return null;
  const row = await tx.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey }, select: { id: true } });
  return { outcome, operationId: row.id, bookingId, paymentIntentId: intentId, amountCents, stripeRefundId };
}

/** The audit row of a refund that failed later and is not asked for again, on the transaction that decided it. */
export async function auditFailedLaterNotResent(
  tx: Prisma.TransactionClient,
  { bookingId, why, ...metadata }: { bookingId: string; stripeRefundId: string; paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; amountCents: number; why: string },
): Promise<void> {
  await createAuditLog(
    {
      action: "booking-payment.card-refund.failed-later-not-resent",
      targetId: bookingId,
      entityType: "PaymentRefund",
      entityId: metadata.stripeRefundId,
      category: "payment",
      severity: "important",
      outcome: "failure",
      summary: `Stripe reported card refund ${metadata.stripeRefundId} failed after accepting it; ${why}. ${FAILED_REFUND_XERO_NOTE_MAY_STAY}.`,
      metadata,
    },
    tx,
  );
}

import "server-only";

import { PaymentRecoveryOperationStatus, PaymentRecoveryOperationType, type Prisma } from "@prisma/client";

import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";

/**
 * THE ONE SHAPE OF A STILL-OWED ROW (`card-refund-still-owed-keys.ts`): a part "Paid another way" close's rest
 * (`INV-PAY-122`), and the debt of a dashboard-refund match undone after its row closed (`INV-PAY-176`). Raised in the
 * transaction of the decision that owes it, under a unique key, so a replay cannot write two.
 */
export async function createStillOwedCardRefundRow(tx: Pick<Prisma.TransactionClient, "paymentRecoveryOperation">, input: {
  idempotencyKey: string;
  /** The row this debt came from: its booking, payment and card payment. */
  from: { bookingId: string; paymentId: string; paymentIntentId: string };
  amountCents: number;
  slices: RefundAllocationSlice[];
  /** Never worded as Stripe's own failure (`lastErrorSuggestsStripeMayHaveRefunded`): nothing was sent. */
  lastError: string;
  raisedAt: Date;
}): Promise<string> {
  const row = await tx.paymentRecoveryOperation.create({
    data: {
      type: PaymentRecoveryOperationType.REFUND_BOOKING_MODIFICATION,
      // Dead as a failed-later row is raised dead (`INV-PAY-128`): PENDING with its attempts spent, never claimed.
      status: PaymentRecoveryOperationStatus.PENDING,
      attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
      nextRetryAt: null,
      bookingId: input.from.bookingId,
      paymentId: input.from.paymentId,
      paymentIntentId: input.from.paymentIntentId,
      amountCents: input.amountCents,
      idempotencyKey: input.idempotencyKey,
      stripeKeyPrefix: input.idempotencyKey,
      ...(input.slices.length > 0 ? { allocationPlan: onOwnKeys(input.slices) as unknown as Prisma.InputJsonValue } : {}),
      lastError: input.lastError,
      createdAt: input.raisedAt,
    },
    select: { id: true },
  });
  return row.id;
}

/**
 * A dashboard refund that Stripe later refused is no longer an answer
 * (INV-PAY-176). Runs inside the refund recorder's transaction, which already
 * holds the Payment row. No new lock.
 */
import { PaymentRecoveryOperationStatus, Prisma, type PaymentRecoveryOperation } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import { CARD_REFUND_OPERATION_WHERE, cardRefundFailureAlreadyOwed, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

/** The delegates the dashboard-answer writer uses. A transaction has them; a test builds the same shape. */
export type DashboardAnswerClient = Pick<
  Prisma.TransactionClient,
  "auditLog" | "cardRefundDashboardAnswer" | "payment" | "paymentRecoveryOperation" | "paymentRefund" | "paymentTransaction" | "$executeRaw"
>;

/** A debt reopened to FAILED inside a transaction. Emailed only after that transaction commits. */
export type DashboardAnswerExhaustionAlert = {
  operation: PaymentRecoveryOperation;
  message: string;
  format: ClubFormat;
};

type AnswerTable = {
  findMany: (args: unknown) => Promise<unknown[]>;
  create: (args: unknown) => Promise<unknown>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
};

type LiveAnswerRow = {
  id: string;
  paymentId: string;
  stripeRefundId: string;
  paymentRecoveryOperationId: string | null;
};

/** The new table, or null when this client was built before the migration. */
export function dashboardAnswerDelegate(client: object | null | undefined): AnswerTable | null {
  if (!client || !("cardRefundDashboardAnswer" in client)) return null;
  const table = (client as { cardRefundDashboardAnswer?: Partial<AnswerTable> }).cardRefundDashboardAnswer;
  if (!table || typeof table.findMany !== "function" || typeof table.create !== "function" || typeof table.updateMany !== "function") {
    return null;
  }
  return table as AnswerTable;
}

export function refundSliceWithoutMark(slice: RefundAllocationSlice, refundId: string): RefundAllocationSlice {
  if (slice.madeRefundId !== refundId) return slice;
  const rest = { ...slice };
  delete rest.madeRefundId;
  return rest;
}

/** The `lastError` of a debt an answer closed. Only such a row is reopened when that refund fails. */
export const CLOSED_BY_ANSWER = "A Stripe refund made outside the app paid this debt.";

/**
 * Drop the live answer for each refund. A debt closed because of that answer
 * (`CLOSED_BY_ANSWER`) is reopened to FAILED with its attempts spent, so the
 * failed-later writer can see the mark and re-plan it. A debt closed any other
 * way (Paid another way, Nothing left owed) is left closed with its mark: the
 * failure is the failed-later writer's, on a row of its own (INV-PAY-142).
 * Neither is done when another row already owes that failure.
 * `clearMark` is for a refusal that writer will not re-plan (a canceled
 * refund): the slice can be sent again only when an officer asks. A
 * PROCESSING row is left as the runner holds it.
 */
export async function releaseDashboardAnswersForFailedRefunds(
  tx: DashboardAnswerClient,
  refundIds: readonly string[],
  options: { clearMark: boolean },
): Promise<DashboardAnswerExhaustionAlert[]> {
  const table = dashboardAnswerDelegate(tx);
  if (!table || refundIds.length === 0) return [];
  const alerts: DashboardAnswerExhaustionAlert[] = [];
  const { CLAIMABLE_PAYMENT_RECOVERY_STATUSES, markPaymentRecoveryOperationFailed } = await import("@/lib/payment-recovery");
  const live = (await table.findMany({
    where: { stripeRefundId: { in: [...refundIds] }, undoneAt: null },
  })) as LiveAnswerRow[];
  const now = new Date();
  for (const answer of live) {
    let bookingId: string | null = null;
    if (answer.paymentRecoveryOperationId) {
      const operation = await tx.paymentRecoveryOperation.findUnique({
        where: { id: answer.paymentRecoveryOperationId },
        select: { id: true, status: true, allocationPlan: true, bookingId: true, lastError: true, paymentId: true },
      });
      if (operation) {
        bookingId = operation.bookingId;
        // A draining release's recorder may already owe this failure on a row
        // of its own; reopening or clearing here too would owe it twice.
        const others = await tx.paymentRecoveryOperation.findMany({
          where: { paymentId: operation.paymentId, id: { not: operation.id }, ...CARD_REFUND_OPERATION_WHERE },
          select: { idempotencyKey: true, status: true, allocationPlan: true },
        });
        const owedElsewhere = cardRefundFailureAlreadyOwed(others, answer.stripeRefundId);
        const closedElsewhere = owedElsewhere || (operation.status === "SUCCEEDED" && operation.lastError !== CLOSED_BY_ANSWER);
        if (operation.status === "SUCCEEDED" && !closedElsewhere) {
          const full = await tx.paymentRecoveryOperation.findUnique({ where: { id: operation.id } });
          if (full) {
            const message = `Stripe refund ${answer.stripeRefundId} failed after it had been recorded as paying this debt.`;
            const format = await getClubFormat();
            const outcome = await markPaymentRecoveryOperationFailed({
              operation: full,
              message,
              terminal: true,
              nextRetryAt: full.nextRetryAt ?? new Date(0),
              fromStatuses: [PaymentRecoveryOperationStatus.SUCCEEDED],
              format,
              client: tx,
              deferAlert: true,
            });
            if (outcome === "failed") alerts.push({ operation: full, message, format });
          }
        }
        if (options.clearMark && operation.status !== "PROCESSING" && !closedElsewhere) {
          const plan = parseRefundAllocationPlan(operation.allocationPlan);
          if (plan?.some((slice) => slice.madeRefundId === answer.stripeRefundId)) {
            const cleared = plan.map((slice) => refundSliceWithoutMark(slice, answer.stripeRefundId));
            const status = operation.status === "SUCCEEDED" ? { in: [...CLAIMABLE_PAYMENT_RECOVERY_STATUSES] } : operation.status;
            await tx.paymentRecoveryOperation.updateMany({
              where: { id: operation.id, status },
              data: { allocationPlan: cleared as unknown as Prisma.InputJsonValue },
            });
          }
        }
      }
    }
    await table.updateMany({ where: { id: answer.id, undoneAt: null }, data: { undoneAt: now } });
    if (!bookingId) {
      bookingId = (await tx.payment.findUnique({ where: { id: answer.paymentId }, select: { bookingId: true } }))?.bookingId ?? null;
    }
    if (!bookingId) continue;
    await createAuditLog(
      {
        action: "booking-payment.card-refund.dashboard-answer-undo",
        targetId: bookingId,
        entityType: "CardRefundDashboardAnswer",
        entityId: answer.id,
        category: "payment",
        severity: "important",
        outcome: "failure",
        summary: `Stripe refund ${answer.stripeRefundId} no longer counts as paying a card refund, because Stripe refused it`,
        metadata: {
          stripeRefundId: answer.stripeRefundId,
          paymentId: answer.paymentId,
          operationId: answer.paymentRecoveryOperationId,
        },
      },
      tx,
    );
  }
  return alerts;
}

/** The exhaustion emails for alerts collected inside a transaction, after it commits. */
export async function alertDashboardAnswerExhaustion(alerts: readonly DashboardAnswerExhaustionAlert[]): Promise<void> {
  if (alerts.length === 0) return;
  const { alertExhaustedPaymentRecoveryOperation } = await import("@/lib/payment-recovery");
  for (const alert of alerts) {
    await alertExhaustedPaymentRecoveryOperation(alert.operation, alert.message, alert.format);
  }
}

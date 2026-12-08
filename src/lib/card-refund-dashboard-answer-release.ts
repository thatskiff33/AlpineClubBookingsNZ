/**
 * A dashboard refund that Stripe later refused is no longer an answer
 * (INV-PAY-176). Runs inside the refund recorder's transaction, which already
 * holds the Payment row. No new lock.
 */
import { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";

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

function withoutMark(slice: RefundAllocationSlice, refundId: string): RefundAllocationSlice {
  if (slice.madeRefundId !== refundId) return slice;
  const rest = { ...slice };
  delete rest.madeRefundId;
  return rest;
}

/**
 * Drop the live answer for each refund. A debt closed because of that answer
 * is reopened to FAILED with its attempts spent, so the failed-later writer
 * can see the mark and re-plan it. `clearMark` is for a refusal that writer
 * will not re-plan (a canceled refund): the slice can be sent again only when
 * an officer asks. A PROCESSING row is left as the runner holds it.
 */
export async function releaseDashboardAnswersForFailedRefunds(
  tx: Prisma.TransactionClient,
  refundIds: readonly string[],
  options: { clearMark: boolean },
): Promise<void> {
  const table = dashboardAnswerDelegate(tx);
  if (!table || refundIds.length === 0) return;
  const live = (await table.findMany({
    where: { stripeRefundId: { in: [...refundIds] }, undoneAt: null },
  })) as LiveAnswerRow[];
  const now = new Date();
  for (const answer of live) {
    let bookingId: string | null = null;
    if (answer.paymentRecoveryOperationId) {
      const operation = await tx.paymentRecoveryOperation.findUnique({
        where: { id: answer.paymentRecoveryOperationId },
        select: { id: true, status: true, allocationPlan: true, bookingId: true },
      });
      if (operation) {
        bookingId = operation.bookingId;
        if (operation.status === "SUCCEEDED") {
          await tx.paymentRecoveryOperation.updateMany({
            where: { id: operation.id, status: "SUCCEEDED" },
            data: {
              status: "FAILED",
              attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
              nextRetryAt: null,
              succeededAt: null,
              lastError: `Stripe refund ${answer.stripeRefundId} failed after it had been recorded as paying this debt.`,
            },
          });
        }
        if (options.clearMark && operation.status !== "PROCESSING") {
          const plan = parseRefundAllocationPlan(operation.allocationPlan);
          if (plan?.some((slice) => slice.madeRefundId === answer.stripeRefundId)) {
            const cleared = plan.map((slice) => withoutMark(slice, answer.stripeRefundId));
            await tx.paymentRecoveryOperation.updateMany({
              where: { id: operation.id, status: operation.status === "SUCCEEDED" ? "FAILED" : operation.status },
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
}
